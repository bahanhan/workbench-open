'use strict';

/**
 * Zero-dependency RFC 6455 WebSocket server for Node.js.
 *
 * CommonJS. Node built-ins only: node:http, node:crypto, node:buffer, node:events.
 *
 *   const { createWsServer } = require('./lib/ws-server');
 *   const server = createWsServer({ port: 6800, onMessage(c, t) { c.send(t); } });
 *   await server.close();
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const CLOSE_NORMAL = 1000;
const CLOSE_GOING_AWAY = 1001;
const CLOSE_PROTOCOL_ERROR = 1002;
const CLOSE_UNSUPPORTED_DATA = 1003;
const CLOSE_INVALID_PAYLOAD = 1007;
const CLOSE_MESSAGE_TOO_BIG = 1009;
const CLOSE_INTERNAL_ERROR = 1011;

/** Hard cap on a single (possibly reassembled) message. */
const DEFAULT_MAX_PAYLOAD = 256 * 1024 * 1024;
/** Cap on reassembled fragmented message, same default. */
const DEFAULT_MAX_MESSAGE = DEFAULT_MAX_PAYLOAD;

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function isControlOpcode(op) {
  return op === OP_CLOSE || op === OP_PING || op === OP_PONG;
}

/**
 * Build a complete unmasked server->client frame as ONE buffer.
 * Writing a single buffer per frame is what keeps concurrent sends from
 * interleaving: Node preserves write order and never splits a buffer across
 * two frames.
 */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode; // FIN=1, RSV=0
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload], header.length + len);
}

function encodeCloseFrame(code, reason) {
  let body;
  if (code === undefined || code === null) {
    body = Buffer.alloc(0);
  } else {
    const r = Buffer.from(String(reason === undefined || reason === null ? '' : reason), 'utf8');
    const trimmed = r.length > 123 ? r.subarray(0, 123) : r;
    body = Buffer.allocUnsafe(2 + trimmed.length);
    body.writeUInt16BE(code, 0);
    trimmed.copy(body, 2);
  }
  return encodeFrame(OP_CLOSE, body);
}

function normalizeReason(reason) {
  if (reason === undefined || reason === null) return '';
  if (Buffer.isBuffer(reason)) return reason.toString('utf8');
  return String(reason);
}

/**
 * Validate that a byte sequence is well-formed UTF-8 (RFC 3629).
 * The test suite sends Chinese text; strict validation is what lets us
 * distinguish a protocol error from a valid multibyte string.
 */
function isValidUtf8(buf) {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b = buf[i];
    if (b < 0x80) {
      i += 1;
    } else if ((b & 0xe0) === 0xc0) {
      if (b < 0xc2 || i + 1 >= n || (buf[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
    } else if ((b & 0xf0) === 0xe0) {
      if (i + 2 >= n) return false;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b === 0xe0 && b1 < 0xa0) return false;
      if (b === 0xed && b1 >= 0xa0) return false; // surrogates
      i += 3;
    } else if ((b & 0xf8) === 0xf0) {
      if (i + 3 >= n) return false;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b === 0xf0 && b1 < 0x90) return false;
      if (b === 0xf4 && b1 >= 0x90) return false;
      if (b > 0xf4) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

function noop() {}

let nextConnId = 1;

class WsConnection extends EventEmitter {
  constructor(opts) {
    super();
    this._socket = opts.socket;
    this._log = opts.logger;
    this._onMessage = opts.onMessage;
    this._onClose = opts.onClose;
    this._onError = opts.onError;
    this._maxPayload = opts.maxPayload;

    // --- public surface -------------------------------------------------
    this.id = opts.id;
    this.remote = opts.remote;
    this.data = {};

    // --- parser / lifecycle state --------------------------------------
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragLen = 0;
    this._fragOpcode = null;
    this._closed = false;      // close frame sent / socket finished
    this._closeNotified = false; // onClose fired exactly once
    this._closeCode = null;
    this._closeReason = null;
    this._recvClose = false;
    this._writeQueue = [];
    this._writing = false;
    this._destroyed = false;

    this._wire();
  }

  // ---------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------

  /**
   * Send a text frame. Safe to call at any time; after close it is a no-op.
   * Sender frames are never masked (server -> client).
   */
  send(text) {
    if (this._closed || this._destroyed || !this._socket.writable) return false;
    const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
    if (payload.length > this._maxPayload) return false;
    this._writeFrame(encodeFrame(OP_TEXT, payload));
    return true;
  }

  /** Send a binary frame (unmasked). */
  sendBinary(data) {
    if (this._closed || this._destroyed || !this._socket.writable) return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
    this._writeFrame(encodeFrame(OP_BINARY, payload));
    return true;
  }

  /** Send a ping frame. */
  ping(payload) {
    if (this._closed || this._destroyed) return false;
    const p = payload === undefined ? Buffer.alloc(0) : Buffer.from(payload);
    this._writeFrame(encodeFrame(OP_PING, p.length > 125 ? p.subarray(0, 125) : p));
    return true;
  }

  /** Send a pong frame. */
  pong(payload) {
    if (this._closed || this._destroyed) return false;
    const p = payload === undefined ? Buffer.alloc(0) : Buffer.from(payload);
    this._writeFrame(encodeFrame(OP_PONG, p.length > 125 ? p.subarray(0, 125) : p));
    return true;
  }

  /**
   * Send a close frame then end the socket. Idempotent.
   */
  close(code, reason) {
    if (this._closed || this._destroyed) return;
    const c = code === undefined || code === null ? CLOSE_NORMAL : code;
    const r = normalizeReason(reason);
    this._closeCode = c;
    this._closeReason = r;
    this._closed = true;
    try {
      this._socket.write(encodeCloseFrame(c, r));
    } catch (_) {
      /* socket already gone */
    }
    // Give the close frame a chance to flush before FIN.
    const sock = this._socket;
    if (sock.writable) {
      setImmediate(() => {
        try { sock.end(); } catch (_) { /* ignore */ }
      });
    }
    this._maybeFinish(CLOSE_NORMAL, '');
  }

  /** Terminate the underlying socket immediately. */
  terminate() {
    this._destroyed = true;
    try { this._socket.destroy(); } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  _writeFrame(buf) {
    // Each frame is a single buffer written once -> frames cannot interleave.
    try {
      this._socket.write(buf);
    } catch (err) {
      this._emitError(err);
    }
  }

  _logDebug(...args) {
    if (this._log && typeof this._log.debug === 'function') this._log.debug(...args);
  }

  _emitError(err) {
    if (typeof this._onError === 'function') {
      try { this._onError(err); } catch (_) { /* user callback must not break us */ }
    } else {
      this.emit('error', err);
    }
  }

  _wire() {
    const sock = this._socket;
    sock.setNoDelay(true);
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('error', (err) => {
      this._failClose(1006, String(err && err.message ? err.message : err));
      this._emitError(err);
    });
    sock.on('close', () => {
      this._failClose(1006, '');
    });
    sock.on('end', () => {
      // Peer half-closed without a close frame.
      this._failClose(1006, '');
    });
  }

  _onData(chunk) {
    if (this._destroyed) return;
    // Incremental buffering: a frame may span several 'data' events, and
    // several frames may arrive in one chunk.
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    try {
      this._processBuffer();
    } catch (err) {
      this._failNow(CLOSE_INTERNAL_ERROR, String(err && err.message ? err.message : err));
      this._emitError(err);
    }
  }

  _processBuffer() {
    while (!this._destroyed && !this._closed) {
      const buf = this._buffer;
      if (buf.length < 2) return;

      const b0 = buf[0];
      const b1 = buf[1];

      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) return this._failNow(CLOSE_PROTOCOL_ERROR, 'RSV bits set');

      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < offset + 2) return;
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) return;
        const big = buf.readBigUInt64BE(offset);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          return this._failNow(CLOSE_MESSAGE_TOO_BIG, 'payload too large');
        }
        payloadLen = Number(big);
        offset += 8;
        if (payloadLen < 65536) {
          // Non-minimal length encoding is a protocol violation.
          return this._failNow(CLOSE_PROTOCOL_ERROR, 'non-minimal 64-bit length');
        }
      }

      if (payloadLen > this._maxPayload) {
        return this._failNow(CLOSE_MESSAGE_TOO_BIG, 'payload too large');
      }

      if (!masked) {
        // RFC 6455: every client frame MUST be masked.
        return this._failNow(CLOSE_PROTOCOL_ERROR, 'client frame not masked');
      }

      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const total = offset + payloadLen;
      if (buf.length < total) return; // wait for more bytes

      // Copy payload out so unmasking never mutates shared buffer memory.
      const payload = Buffer.allocUnsafe(payloadLen);
      buf.copy(payload, 0, offset, total);

      if (maskKey) {
        // All-zero mask key is valid and is handled naturally: x ^ 0 === x.
        const k0 = maskKey[0], k1 = maskKey[1], k2 = maskKey[2], k3 = maskKey[3];
        const n = payloadLen;
        let i = 0;
        const fastEnd = n - (n % 4);
        for (; i < fastEnd; i += 4) {
          payload[i] ^= k0;
          payload[i + 1] ^= k1;
          payload[i + 2] ^= k2;
          payload[i + 3] ^= k3;
        }
        for (; i < n; i++) payload[i] ^= maskKey[i & 3];
      }

      this._buffer = buf.subarray(total);

      this._handleFrame(fin, opcode, payload);
      if (this._destroyed || this._recvClose) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (isControlOpcode(opcode)) {
      if (!fin) return this._failNow(CLOSE_PROTOCOL_ERROR, 'fragmented control frame');
      if (payload.length > 125) return this._failNow(CLOSE_PROTOCOL_ERROR, 'control frame too large');
      if (opcode === OP_PING) {
        this.pong(payload);
        return;
      }
      if (opcode === OP_PONG) {
        return; // ignore
      }
      // close
      this._handleCloseFrame(payload);
      return;
    }

    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (this._fragOpcode !== null) {
        return this._failNow(CLOSE_PROTOCOL_ERROR, 'new data frame during fragmentation');
      }
      if (fin) {
        this._deliver(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragments = [payload];
        this._fragLen = payload.length;
      }
      return;
    }

    if (opcode === OP_CONT) {
      if (this._fragOpcode === null) {
        return this._failNow(CLOSE_PROTOCOL_ERROR, 'continuation without start');
      }
      this._fragLen += payload.length;
      if (this._fragLen > this._maxPayload) {
        return this._failNow(CLOSE_MESSAGE_TOO_BIG, 'fragmented message too large');
      }
      this._fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragments, this._fragLen);
        const op = this._fragOpcode;
        this._fragments = [];
        this._fragLen = 0;
        this._fragOpcode = null;
        this._deliver(op, full);
      }
      return;
    }

    return this._failNow(CLOSE_PROTOCOL_ERROR, 'unknown opcode 0x' + opcode.toString(16));
  }

  _deliver(opcode, payload) {
    if (opcode === OP_TEXT) {
      if (!isValidUtf8(payload)) {
        return this._failNow(CLOSE_INVALID_PAYLOAD, 'invalid UTF-8');
      }
      if (typeof this._onMessage === 'function') {
        this._onMessage(this, payload.toString('utf8'));
      }
      return;
    }
    if (opcode === OP_BINARY) {
      // Accepted; payload intentionally ignored per spec, but we expose it
      // through an event so callers that care can opt in.
      if (this.emit !== undefined) this.emit('binary', payload);
      return;
    }
  }

  _handleCloseFrame(payload) {
    this._recvClose = true;
    let code = CLOSE_NORMAL;
    let reason = '';
    if (payload.length === 1) {
      return this._failNow(CLOSE_PROTOCOL_ERROR, 'close payload length 1');
    }
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      const rb = payload.subarray(2);
      if (!isValidUtf8(rb)) {
        return this._failNow(CLOSE_INVALID_PAYLOAD, 'invalid UTF-8 in close reason');
      }
      reason = rb.toString('utf8');
      if (code < 1000 || code === 1004 || code === 1005 || code === 1006 || code === 1015 || (code >= 1016 && code <= 2999)) {
        // Treat as protocol error per RFC, but still echo a valid close.
        this._failNow(CLOSE_PROTOCOL_ERROR, 'invalid close code');
        return;
      }
    }
    // Echo the close frame and end.
    if (!this._closed) {
      this._closed = true;
      try { this._socket.write(encodeCloseFrame(code, reason)); } catch (_) { /* ignore */ }
    }
    this._maybeFinish(code, reason);
    try { this._socket.end(); } catch (_) { /* ignore */ }
  }

  /** Called by our own close()/terminal paths and by socket teardown. */
  _failClose(code, reason) {
    this._maybeFinish(code, reason);
  }

  _failNow(code, reason) {
    if (this._closeCode === null) {
      this._closeCode = code;
      this._closeReason = reason;
    }
    if (!this._closed) {
      this._closed = true;
      try { this._socket.write(encodeCloseFrame(code, reason)); } catch (_) { /* ignore */ }
    }
    this._maybeFinish(code, reason);
    this._destroyed = true;
    try { this._socket.end(); } catch (_) { /* ignore */ }
    setImmediate(() => {
      try { if (!this._socket.destroyed) this._socket.destroy(); } catch (_) { /* ignore */ }
    });
  }

  _maybeFinish(code, reason) {
    if (this._closeNotified) return;
    this._closeNotified = true;
    const finalCode = this._closeCode !== null ? this._closeCode : code;
    const finalReason = this._closeReason !== null ? this._closeReason : normalizeReason(reason);
    if (typeof this._onClose === 'function') {
      try { this._onClose(this, finalCode, finalReason); } catch (_) { /* ignore */ }
    }
  }
}

/**
 * @param {object} options
 * @param {string} [options.host='127.0.0.1']
 * @param {number} [options.port=6800]
 * @param {string} [options.path='/']
 * @param {(conn)=>void} [options.onOpen]
 * @param {(conn, text)=>void} [options.onMessage]
 * @param {(conn, code, reason)=>void} [options.onClose]
 * @param {(err)=>void} [options.onError]
 * @param {object} [options.logger]
 * @param {number} [options.maxPayload]
 * @returns {{ close: () => Promise<void>, address: () => {host: string, port: number}, server: import('node:http').Server }}
 */
function createWsServer(options = {}) {
  const host = options.host === undefined ? '127.0.0.1' : options.host;
  const port = options.port === undefined ? 6800 : options.port;
  const path = options.path === undefined ? '/' : options.path;
  const logger = options.logger || null;
  const maxPayload = options.maxPayload === undefined ? DEFAULT_MAX_PAYLOAD : options.maxPayload;

  const onOpen = typeof options.onOpen === 'function' ? options.onOpen : noop;
  const onMessage = typeof options.onMessage === 'function' ? options.onMessage : noop;
  const onClose = typeof options.onClose === 'function' ? options.onClose : noop;
  const onError = typeof options.onError === 'function' ? options.onError : noop;

  const connections = new Set();

  const server = http.createServer((req, res) => {
    // Plain HTTP request (no Upgrade header) -> not a websocket endpoint.
    res.writeHead(426, {
      'Content-Type': 'text/plain; charset=utf-8',
      Connection: 'close',
      Upgrade: 'websocket',
    });
    res.end('Upgrade Required\n');
  });

  server.on('upgrade', (req, socket, head) => {
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const connection = String(req.headers.connection || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const version = req.headers['sec-websocket-version'];

    const bad = (status, text) => {
      try {
        socket.write(
          `HTTP/1.1 ${status} ${text}\r\n` +
            'Connection: close\r\n' +
            'Content-Type: text/plain; charset=utf-8\r\n' +
            `Content-Length: ${Buffer.byteLength(text)}\r\n` +
            '\r\n' +
            text
        );
      } catch (_) { /* ignore */ }
      try { socket.end(); } catch (_) { /* ignore */ }
    };

    if (upgrade !== 'websocket' || !connection.split(',').map((s) => s.trim()).includes('upgrade')) {
      return bad(400, 'Bad Request');
    }
    if (typeof key !== 'string' || key.length === 0) {
      return bad(400, 'Bad Request');
    }
    if (version !== '13') {
      try {
        socket.write('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n');
      } catch (_) { /* ignore */ }
      try { socket.end(); } catch (_) { /* ignore */ }
      return;
    }

    // Exact path match (ignoring query string).
    let reqPath;
    try {
      reqPath = new URL(req.url, 'http://localhost').pathname;
    } catch (_) {
      return bad(400, 'Bad Request');
    }
    if (reqPath !== path) {
      return bad(404, 'Not Found');
    }

    let accept;
    try {
      accept = acceptKey(key);
    } catch (err) {
      return bad(400, 'Bad Request');
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n'
    );

    const remote = `${socket.remoteAddress || 'unknown'}:${socket.remotePort || 0}`;
    const conn = new WsConnection({
      socket,
      logger,
      maxPayload,
      onMessage,
      onClose: (c, code, reason) => {
        connections.delete(c);
        onClose(c, code, reason);
      },
      onError,
      id: nextConnId++,
      remote,
    });
    connections.add(conn);

    // Any bytes the client sent alongside the handshake.
    if (head && head.length > 0) conn._onData(head);

    try {
      onOpen(conn);
    } catch (err) {
      onError(err);
    }
  });

  server.on('error', (err) => {
    onError(err);
  });

  if (logger && typeof logger.debug === 'function') {
    logger.debug(`[ws-server] listening on ws://${host}:${port}${path}`);
  }

  server.listen(port, host);

  return {
    server,
    address() {
      const a = server.address();
      if (a && typeof a === 'object') return { host: a.address, port: a.port };
      return { host, port };
    },
    connections,
    close() {
      return new Promise((resolve) => {
        for (const conn of Array.from(connections)) {
          try { conn.close(CLOSE_GOING_AWAY, 'server shutting down'); } catch (_) { /* ignore */ }
        }
        try { server.close(() => resolve()); } catch (_) { resolve(); }
        // Safety net: force-destroy lingering sockets shortly after.
        const t = setTimeout(() => {
          for (const conn of Array.from(connections)) conn.terminate();
          resolve();
        }, 500);
        if (typeof t.unref === 'function') t.unref();
      });
    },
  };
}

module.exports = {
  createWsServer,
  WsConnection,
  acceptKey,
  encodeFrame,
  OP_TEXT,
  OP_BINARY,
  OP_CONT,
  OP_CLOSE,
  OP_PING,
  OP_PONG,
};
