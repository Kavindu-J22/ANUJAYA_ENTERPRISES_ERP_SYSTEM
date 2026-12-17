const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { Account, Attempt, Session, YARDS } = require('../models/spareParts');
const { BCRYPT_COST, getAdminAuthRecord, signAuthToken, verifyTokenSignature, resolveSigningSecret, validatePasswordPolicy } = require('./authService');
const { cleanFields, fail, runMutation } = require('./integrity');

function yardId(id) {
  if (typeof id !== 'string' || !Object.hasOwn(YARDS, id)) fail(400, 'Select a valid spare parts yard.');
  return id;
}

function validSecret(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 72;
}

function newSecret(body) {
  const { newPassword, confirmPassword } = body;
  if (!validSecret(newPassword) || newPassword !== confirmPassword) fail(400, 'Enter and confirm the new credential.');
  if (/^\d+$/.test(newPassword)) {
    const ascending = '01234567890123456789';
    const descending = '98765432109876543210';
    if (newPassword.length < 6 || /^(\d)\1+$/.test(newPassword) ||
        ascending.includes(newPassword) || descending.includes(newPassword)) {
      fail(400, 'Use at least six digits and avoid repeated or sequential PINs.');
    }
  } else {
    const policy = validatePasswordPolicy(newPassword);
    if (!policy.valid) fail(400, policy.message);
  }
  return newPassword;
}

// A database-backed fixed window counts requests before bcrypt and is shared by API instances.
async function limit(scope, threshold) {
  const interval = 15 * 60 * 1000;
  const window = Math.floor(Date.now() / interval);
  const _id = scope + ':' + window;
  const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((window + 1) * interval) } };
  let row;
  try {
    row = await Attempt.findOneAndUpdate({ _id }, update, { upsert: true, returnDocument: 'after' }).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    row = await Attempt.findOneAndUpdate({ _id }, update, { returnDocument: 'after' }).lean();
  }
  if (row.count > threshold) fail(429, 'Too many attempts. Try again after the current 15-minute window.');
  return _id;
}

async function signingSecret() {
  const admin = await getAdminAuthRecord();
  if (!admin?.tokenSecret && (process.env.AUTH_TOKEN_SECRET?.trim().length ?? 0) < 16) {
    fail(503, 'Configure the application signing secret before opening the spare parts portal.');
  }
  return resolveSigningSecret(admin);
}

function bootstrapMatches(credential, configured) {
  if (!validSecret(configured)) return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(credential), digest(configured));
}

async function login(body) {
  const input = cleanFields(body, ['yard', 'credential']);
  const yard = yardId(input.yard);
  await limit('login:' + yard, 12);
  if (!validSecret(input.credential)) fail(401, 'Invalid yard credential.');
  let account = await Account.findById(yard).select('+passwordHash').lean();
  if (!account) {
    const configured = process.env['SPARE_' + yard + '_INITIAL_PIN'];
    if (!bootstrapMatches(input.credential, configured)) fail(401, 'Invalid yard credential or yard is unavailable.');
    const passwordHash = await bcrypt.hash(configured, BCRYPT_COST);
    try {
      await runMutation('spare-yard-bootstrap', {}, { actor: 'spare:' + yard }, async (session, audit) => {
        const result = await Account.updateOne({ _id: yard }, { $setOnInsert: {
          passwordHash, tokenVersion: 1, enabled: true, setupRequired: true
        } }, { upsert: true, session });
        if (result.upsertedCount) await audit('spare.yard-credential.bootstrap', { yard });
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    account = await Account.findById(yard).select('+passwordHash').lean();
  }
  if (!account?.enabled || !account.passwordHash || !await bcrypt.compare(input.credential, account.passwordHash)) {
    fail(401, 'Invalid yard credential or yard is unavailable.');
  }
  const secret = await signingSecret();
  const jti = randomUUID();
  const expiresAt = new Date(Date.now() + (account.setupRequired ? 10 * 60 : 12 * 60 * 60) * 1000);
  await Session.create({ _id: jti, yard, version: account.tokenVersion, expiresAt });
  const identity = { yard, role: 'SPARE_PARTS_CASHIER', path: 'spare-parts', title: YARDS[yard], setupRequired: account.setupRequired };
  const token = signAuthToken({ ...identity, sub: 'spare:' + yard, jti, tv: account.tokenVersion }, secret);
  // Keep request counts within the current window even when some logins succeed.
  return { user: identity, token, expiresAt };
}

async function identity(req, allowSetup = false) {
  const token = /^Bearer ([^ ]+)$/i.exec(req.get('Authorization') || '')?.[1];
  if (!token || token.length > 4096) fail(401, 'Sign in to the spare parts portal.');
  const payload = verifyTokenSignature(token, await signingSecret());
  if (payload?.role !== 'SPARE_PARTS_CASHIER') fail(403, 'A spare parts cashier account is required.');
  const yard = yardId(payload.yard);
  const account = await Account.findById(yard).lean();
  const session = await Session.exists({ _id: payload.jti, yard, version: payload.tv, expiresAt: { $gt: new Date() } });
  if (!account?.enabled || account.tokenVersion !== payload.tv || !session || account.setupRequired !== payload.setupRequired) {
    fail(401, 'Yard session expired. Sign in again.');
  }
  if (!allowSetup && account.setupRequired) fail(403, 'Change the temporary credential before opening the cashier portal.');
  return { yard, role: payload.role, path: 'spare-parts', sub: 'spare:' + yard, title: YARDS[yard],
    setupRequired: account.setupRequired, jti: payload.jti, version: payload.tv };
}

function updateAccount(yard, values, version, actor, action) {
  return runMutation('spare-yard-account:' + yard, {}, { actor }, async (session, audit) => {
    const account = await Account.findById(yard).session(session).lean();
    if (version !== undefined && version !== (account?.tokenVersion ?? 0)) fail(409, 'The yard account changed. Refresh and retry.');
    if (!account?.enabled && action === 'setup') fail(403, 'Yard account is disabled.');
    const saved = await Account.findOneAndUpdate({ _id: yard }, { $set: values, $inc: { tokenVersion: 1 } },
      { upsert: !account, returnDocument: 'after', session }).lean();
    await Session.deleteMany({ yard }, { session });
    await audit('spare.yard-credential.' + action, { yard, enabled: saved.enabled, version: saved.tokenVersion });
    return accountSummary(yard, saved, Boolean(values.passwordHash || account?.passwordChangedAt || account?.setupRequired));
  });
}

async function finishSetup(user, body) {
  if (!user.setupRequired) fail(403, 'This session is already configured.');
  await limit('setup:' + user.yard, 10);
  const secret = newSecret(cleanFields(body, ['newPassword', 'confirmPassword']));
  const account = await Account.findById(user.yard).select('+passwordHash').lean();
  if (account?.passwordHash && await bcrypt.compare(secret, account.passwordHash)) fail(400, 'Choose a different credential.');
  const hash = await bcrypt.hash(secret, BCRYPT_COST);
  return updateAccount(user.yard, { passwordHash: hash, setupRequired: false, passwordChangedAt: new Date() },
    user.version, user.sub, 'setup');
}

function accountSummary(yard, account, configured = Boolean(account?.passwordHash)) {
  return { yard, name: YARDS[yard], configured, enabled: account?.enabled ?? false,
    setupRequired: account?.setupRequired ?? false, passwordChangedAt: account?.passwordChangedAt,
    revision: account?.tokenVersion ?? 0 };
}

async function accounts() {
  const rows = await Account.find().select('+passwordHash').lean();
  return Object.keys(YARDS).map(yard => accountSummary(yard, rows.find(row => row._id === yard)));
}

async function administer(yard, body, actor) {
  yardId(yard);
  await limit('admin-reset', 12);
  const input = cleanFields(body, ['currentPassword', 'newPassword', 'confirmPassword', 'enabled', 'revision']);
  const admin = await getAdminAuthRecord();
  if (!admin?.passwordHash || !validSecret(input.currentPassword) || !await bcrypt.compare(input.currentPassword, admin.passwordHash)) {
    fail(403, 'The current administrator password is incorrect.');
  }
  if (!Number.isSafeInteger(input.revision) || typeof input.enabled !== 'boolean') fail(400, 'Select account status and refresh its revision.');
  const account = await Account.findById(yard).select('+passwordHash').lean();
  const values = { enabled: input.enabled };
  if (input.newPassword || input.confirmPassword) {
    const secret = newSecret(input);
    if (account?.passwordHash && await bcrypt.compare(secret, account.passwordHash)) fail(400, 'Choose a different credential.');
    values.passwordHash = await bcrypt.hash(secret, BCRYPT_COST);
    values.setupRequired = false;
    values.passwordChangedAt = new Date();
  } else if (input.enabled && !account?.passwordHash) fail(400, 'Set a credential before enabling this account.');
  return updateAccount(yard, values, input.revision, actor, values.passwordHash ? 'reset' : 'access');
}

module.exports = { yardId, login, identity, finishSetup, accounts, administer, logout: user => Session.deleteOne({ _id: user.jti }) };
