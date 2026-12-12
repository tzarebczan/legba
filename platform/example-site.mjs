import { createServer } from 'node:http';
import { once } from 'node:events';

export async function exampleSite(port = 7332, host = '127.0.0.1') {
  const server = createServer((req, res) => {
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(
      '<!doctype html><title>Order review</title><style>body{font:22px system-ui;background:#f1f4f3;color:#17302d;margin:8% 20%}main{background:white;padding:52px;border-radius:26px}h1{font-size:42px;margin:10px 0 32px}p{display:flex;justify-content:space-between;border-bottom:1px solid #ddd;padding-bottom:10px}button,input{padding:14px;font:inherit;border-radius:8px;border:1px solid #ccc}button{background:#175f50;color:white}output{display:block;margin-top:24px;color:#175f50}</style>' +
        '<main>LEGBA / SAMPLE APP<h1>Order review</h1><p>Maple desk tray <b class="price">48</b></p><p>Task lamp <b class="price">115</b></p><p>Pen set <b class="price">24</b></p>' +
        '<label>Quantity <input id="qty" value="1" size="4"></label> <button>Calculate</button><output></output></main>' +
        '<script>document.querySelector("button").onclick=()=>{document.querySelector("output").textContent="Total $"+187*Number(document.querySelector("input").value)}</script>',
    );
  });
  server.listen(port, host);
  await once(server, 'listening');
  return { origin: 'http://' + host + ':' + server.address().port, close: () => server.close() };
}
