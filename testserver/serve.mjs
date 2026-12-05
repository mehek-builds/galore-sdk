// Serves the practice API handler locally for SDK tests: node testserver/serve.mjs <path-to-sandbox.mjs> <port>
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
const [, , handlerPath, port = '8799'] = process.argv;
const { default: handler } = await import(pathToFileURL(handlerPath).href);
createServer((req, res) => handler(req, res)).listen(Number(port), '127.0.0.1', () => console.log(`listening ${port}`));
