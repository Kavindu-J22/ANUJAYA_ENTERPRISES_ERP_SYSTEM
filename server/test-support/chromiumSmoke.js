const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function startBrowser(executable, profile) {
  const child = spawn(executable, [
    '--headless=new', '--no-sandbox', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--window-size=1600,1080', `--user-data-dir=${profile}`, 'about:blank'
  ], { windowsHide: true, stdio: 'ignore' });
  let socket;
  const stop = async () => {
    socket?.close();
    if (child.pid && child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  };
  try {
    let port;
    const deadline = Date.now() + 12000;
    while (!port && Date.now() < deadline) {
      const data = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      port = Number(data.split('\n')[0]);
      if (!port) await delay(100);
    }
    if (!port) throw new Error('Chromium DevTools port was unavailable.');
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = tabs.find(tab => tab.type === 'page');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });

    let sequence = 0;
    const replies = new Map();
    socket.addEventListener('message', event => {
      const reply = JSON.parse(event.data);
      replies.get(reply.id)?.(reply);
    });

    const command = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        replies.delete(id);
        reject(new Error(`Chromium command timed out: ${method}`));
      }, 8000);
      replies.set(id, reply => {
        clearTimeout(timeout);
        replies.delete(id);
        if (reply.error) reject(new Error(reply.error.message));
        else resolve(reply.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });

    const evaluate = async expression => {
      const { result, exceptionDetails } = await command('Runtime.evaluate', { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };

    const waitFor = async expression => {
      const end = Date.now() + 10000;
      while (Date.now() < end) {
        const value = await evaluate(expression);
        if (value) return value;
        await delay(100);
      }
      throw new Error(`Browser condition did not become true: ${expression}`);
    };

    const click = async label => {
      const button = `[...document.querySelectorAll('button')].find(el => el.innerText.includes(${JSON.stringify(label)}))`;
      await waitFor(`Boolean(${button})`);
      await evaluate(`(${button}).click()`);
    };

    await command('Page.enable');
    return { command, evaluate, waitFor, click, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

module.exports = { startBrowser };
