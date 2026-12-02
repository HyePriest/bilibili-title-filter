// Run: node tests/serve-rendering-tests.cjs
// Serves the extension source plus the browser test pages:
//   /                    rendering.test.html    (homepage filter)
//   /index.html          feed-loading.test.html (automatic feed loading)
//   /ad-filter.test.html ad-filter.test.html
//   /popup-test.html     the real popup with a mocked chrome.* API
// No extension installation or real browser storage is used.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pages = new Map([
  ['/', 'rendering.test.html'],
  ['/index.html', 'feed-loading.test.html'],
  ['/ad-filter.test.html', 'ad-filter.test.html']
]);
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };

function send(response, file, type) {
  response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(response);
}

function start(port = 0) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      if (pages.has(pathname)) {
        send(response, path.join(__dirname, pages.get(pathname)), 'text/html');
        return;
      }
      if (pathname === '/popup-test.html') {
        const html = fs.readFileSync(path.join(root, 'src/popup/popup.html'), 'utf8')
          .replace(/src="\.\.\//g, 'src="/src/')
          .replace(/src="(tag-editor|subtitle-panel|popup)\.js"/g, 'src="/src/popup/$1.js"')
          .replace('href="popup.css"', 'href="/src/popup/popup.css"')
          .replace('<script src="/src/shared/special-types.js">', '<script src="/tests/popup-mock.js"></script><script src="/src/shared/special-types.js">');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(html);
        return;
      }
      const file = path.join(root, pathname);
      if ((pathname.startsWith('/src/') || pathname.startsWith('/tests/')) && file.startsWith(root) && fs.existsSync(file)) {
        send(response, file, types[path.extname(file)] || 'text/plain');
        return;
      }
      response.writeHead(404).end();
    }).listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (require.main === module) {
  start().then((server) => console.log(`Rendering tests: http://127.0.0.1:${server.address().port}/`));
}

module.exports = { start };
