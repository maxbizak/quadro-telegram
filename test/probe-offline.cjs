// «Нет интернета» on Telegram's screen (1.5.1, manifest offline: partial, kernel §12у), hidden window only: Hub's page tells the
// screen's frame the network went (the bridge event «net», as Hub sends it from quadro.net) — the screen says what waits for the
// network and what works without it; the network back — the line goes.
//   QUADRO_PROBE_LOGIN=test_owner:<password> QUADRO_DEV_PACKAGES=<this folder>\dist PROBE_OUT=<folder> \
//   electron <Hub>/apps/desktop/scripts/probe.cjs --addr apps.localhost --port 5291 --path p/quadro.telegram --bridges \
//     --apps <empty folder> --steps test/probe-offline.cjs        (the copy started with HUB_DEV_PACKAGES=<a folder with this dist>)
/* eslint-disable */
const OUT = process.env.PROBE_OUT || '.';

module.exports = async (probe) => {
  const { win, js, wait, log } = probe;
  const frame = async () => {
    for (const x of win.webContents.mainFrame.framesInSubtree.filter((f) => f !== win.webContents.mainFrame)) {
      try {
        if (await x.executeJavaScript('!!document.querySelector(".tg")')) return x;
      } catch {}
    }
    return null;
  };
  const inFrame = async (expr) => (await frame())?.executeJavaScript(expr) ?? null;
  const until = async (expr, ms = 30000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await inFrame(expr).catch(() => null);
      if (v) return v;
      if (Date.now() > end) throw new Error('не дождался в кадре: ' + expr + ' — на экране: ' + String(await inFrame('document.body.innerText').catch(() => '')).slice(0, 300));
      await wait(250);
    }
  };
  // Hub's page speaks to the frame (only the parent may): the bridge's event «net».
  const net = (online) =>
    js(`(() => { for (const f of document.querySelectorAll('iframe')) f.contentWindow.postMessage({ protocol: 'quadro.bridge', v: 1, event: 'net', data: { online: ${online} } }, '*'); return true; })()`);

  await until(`document.body.innerText.includes('Telegram')`, 60000);
  await until(`!document.body.innerText.includes('Проверяю Telegram')`, 30000);
  if (await inFrame(`document.body.innerText.includes('Нет интернета')`)) throw new Error('«Нет интернета» при сети');
  await net(false);
  await until(`document.body.innerText.includes('Нет интернета')`);
  const line = await inFrame(`document.querySelector('.tg-offline').innerText.replace(/\\s+/g, ' ')`);
  log('OFFLINE', line);
  if (!/выгрузки/.test(line) || !/Работы/.test(line)) throw new Error('не сказано, что работает без сети: ' + line);
  await probe.shot(`${OUT}/offline.png`);
  await net(true);
  await until(`!document.querySelector('.tg-offline')`);
  log('OK', '«Нет интернета» появляется без сети и уходит, когда она вернулась');
};
