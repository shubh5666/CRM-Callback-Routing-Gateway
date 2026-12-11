import http from 'node:http';
import express from 'express';
import { GatewayError } from './contracts.js';

export function localApp() {
  const app = express();
  app.disable('x-powered-by');
  return app;
}

export function listen(app, port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve({
        port: server.address().port,
        close: () => new Promise((done, fail) => server.close(err => err ? fail(err) : done()))
      });
    });
  });
}

export function requireJson(req, res, next) {
  if (!req.is('application/json')) return next(new GatewayError(415, 'json_required'));
  next();
}
export const parseJson = express.json({ limit: '16kb', inflate: false, strict: false });

export function httpError(error) {
  if (error instanceof GatewayError) return error;
  if (error instanceof URIError && error.status === 400) return new GatewayError(400, 'invalid_url_encoding');
  if (error.type === 'entity.parse.failed') return new GatewayError(400, 'malformed_json');
  if (error.status === 413) return new GatewayError(413, 'payload_too_large');
  if (error.status === 415) return new GatewayError(415, 'unsupported_encoding');
  return new GatewayError(500, 'internal_error', { cause: error });
}

// Only the port varies. No URL resolution, redirect following, environment proxy or credentials.
export function localRequest(port, path, { method = 'GET', body, raw, contentType = 'application/json' } = {}) {
  const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path, method, agent: false,
      headers: data === undefined ? {} : { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(data) },
      signal: AbortSignal.timeout(10000)
    }, res => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch (cause) { reject(new Error('Invalid JSON from local HTTP service.', { cause })); }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
