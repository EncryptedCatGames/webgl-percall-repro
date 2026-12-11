// Recorder for the repro (MIT), from a larger test harness.
//   electron electron-main.cjs --url=<url> --out=<dir> --mode=perf|capture|shot
//     [--vsync=on|off] [--w=1920 --h=1080] [--snaps=8,12] [--timeout=240]
// perf: waits for the page's own cp:perf "done" signal and writes perf.json.
// capture: records every WebGL2 call (recorder in preload.cjs) and reads the frame back at
//   each snapshot time, for the Node + ANGLE replay.
// shot: a window screenshot at each snapshot time.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');

const arg = (k, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const url = arg('url');
const out = path.resolve(arg('out', 'out'));
const mode = arg('mode', 'perf');
const vsync = arg('vsync', 'on') !== 'off';
const W = Number(arg('w', 1920));
const H = Number(arg('h', 1080));
const snaps = arg('snaps', '8');
const timeout = Number(arg('timeout', 240));
fs.mkdirSync(out, { recursive: true });

app.commandLine.appendSwitch('use-angle', 'd3d11');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('force_high_performance_gpu');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Keep frames coming when the PC's display is asleep or the window is covered: Chromium's
// native occlusion check otherwise stops requestAnimationFrame and the capture never ends.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
if (!vsync) {
  app.commandLine.appendSwitch('disable-gpu-vsync');
  app.commandLine.appendSwitch('disable-frame-rate-limit');
}

const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.log(line);
  fs.appendFileSync(path.join(out, 'electron.log'), line + '\n');
};

app.whenReady().then(async () => {
  const gpu = await app.getGPUInfo('complete').catch((e) => ({ error: String(e) }));
  fs.writeFileSync(path.join(out, 'gpu-info.json'), JSON.stringify(gpu, null, 1));
  const win = new BrowserWindow({
    width: W,
    height: H,
    useContentSize: true,
    show: true,
    x: 0,
    y: 0,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: false,
      sandbox: false,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: [
        `--x3-out=${out}`,
        `--x3-mode=${mode}`,
        `--x3-snaps=${snaps}`,
        `--x3-hide=${arg('hide', '')}`,
        `--x3-snapfrom=${process.env.X3_SNAP_FROM || ''}`,
      ],
    },
  });
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) fs.appendFileSync(path.join(out, 'console.log'), `[${level}] ${message}\n`);
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log('renderer gone', JSON.stringify(d));
    app.exit(3);
  });
  ipcMain.on('x3', async (_e, msg) => {
    log('page:', JSON.stringify(msg).slice(0, 400));
    if (msg.type === 'shot') {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(out, `electron-${msg.name}.png`), img.toPNG());
    }
    if (msg.type === 'finish') setTimeout(() => app.exit(msg.code ?? 0), 300);
  });
  setTimeout(() => {
    log('timeout');
    app.exit(2);
  }, timeout * 1000);
  log('open', url, 'mode', mode, 'vsync', vsync);
  await win.loadURL(url);
});
