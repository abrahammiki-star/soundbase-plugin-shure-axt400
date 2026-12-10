import net from 'node:net';

const DEFAULT_PORT = 2202;
const CONNECT_TIMEOUT_MS = 2500;
const COMMAND_TIMEOUT_MS = 3000;

export async function probe({ host, port = DEFAULT_PORT }) {
  const client = new ShureAxt400Client({ host, port });
  try {
    await client.connect(1200);
    const identity = await client.identify();
    client.close();
    if (identity.model && identity.model.toUpperCase().includes('AXT400')) {
      return identity;
    }
    return identity.model ? identity : null;
  } catch {
    client.close();
    return null;
  }
}

export class ShureAxt400Client {
  constructor({ host, port = DEFAULT_PORT }) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.listeners = new Set();
    this.onFatal = null;
    this.closed = false;
  }

  connect(timeoutMs = CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;

      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Connection timeout to ${this.host}:${this.port}`));
      }, timeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });

      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      socket.on('data', (chunk) => {
        this.buffer += chunk.toString('ascii');
        this._drainMessages();
      });

      socket.on('close', () => {
        if (!this.closed) {
          this.onFatal?.(new Error(`Connection closed by ${this.host}:${this.port}`));
        }
      });

      socket.on('error', (err) => {
        if (!this.closed) {
          this.onFatal?.(err);
        }
      });
    });
  }

  _drainMessages() {
    let startIdx;
    while ((startIdx = this.buffer.indexOf('<')) !== -1) {
      const endIdx = this.buffer.indexOf('>', startIdx);
      if (endIdx === -1) break;
      const raw = this.buffer.slice(startIdx + 1, endIdx).trim();
      this.buffer = this.buffer.slice(endIdx + 1);
      for (const fn of this.listeners) {
        fn(raw);
      }
    }
  }

  sendCommand(cmd, matchRegex, timeoutMs = COMMAND_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Socket is not connected'));
      }

      const timer = setTimeout(() => {
        this.listeners.delete(onMsg);
        reject(new Error(`Timeout waiting for reply to: ${cmd}`));
      }, timeoutMs);

      const onMsg = (msg) => {
        if (!matchRegex || matchRegex.test(msg)) {
          clearTimeout(timer);
          this.listeners.delete(onMsg);
          resolve(msg);
        }
      };

      this.listeners.add(onMsg);
      this.socket.write(`${cmd}\r\n`);
    });
  }

  async identify() {
    const modelReply = await this.sendCommand('< GET MODEL >', /^REP MODEL/i);
    const modelMatch = modelReply.match(/REP MODEL\s+\{?([^}>]+)\}?/i);
    const model = modelMatch ? modelMatch[1].trim() : 'AXT400';

    let firmware = 'unknown';
    try {
      const fwReply = await this.sendCommand('< GET FW_VER >', /^REP FW_VER/i, 1500);
      const fwMatch = fwReply.match(/REP FW_VER\s+\{?([^}>]+)\}?/i);
      if (fwMatch) firmware = fwMatch[1].trim();
    } catch {
      // Optional on older firmware
    }

    return {
      manufacturer: 'Shure',
      model,
      firmware,
    };
  }

  async sweep({ startHz, stopHz, pointCount }) {
    const startKhz = Math.round(startHz / 1000);
    const stopKhz = Math.round(stopHz / 1000);
    const stepKhz = Math.max(25, Math.round((stopKhz - startKhz) / Math.max(1, pointCount - 1)));

    const points = new Array(pointCount).fill(-115);

    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Socket disconnected during sweep'));
      }

      let receivedCount = 0;
      const timer = setTimeout(() => {
        this.listeners.delete(onScanMsg);
        if (receivedCount > 0) {
          resolve(points);
        } else {
          reject(new Error('AXT400 scan sweep timed out'));
        }
      }, 4500);

      const onScanMsg = (msg) => {
        const scanMatch = msg.match(/^REP\s+\d+\s+SCAN\s+(\d+)\s+(\d+)/i);
        if (scanMatch) {
          const freqHz = Number(scanMatch[1]) * 1000;
          const rawRssi = Number(scanMatch[2]);
          const dbm = rawRssi <= 0 ? -120 : rawRssi - 128;

          const idx = Math.round(((freqHz - startHz) / (stopHz - startHz)) * (pointCount - 1));
          if (idx >= 0 && idx < pointCount) {
            points[idx] = dbm;
          }
          receivedCount++;

          if (freqHz >= stopHz - stepKhz * 1000 || receivedCount >= pointCount) {
            clearTimeout(timer);
            this.listeners.delete(onScanMsg);
            resolve(points);
          }
        }
      };

      this.listeners.add(onScanMsg);
      this.socket.write(`< SET 1 SCAN ${startKhz} ${stopKhz} ${stepKhz} >\r\n`);
    });
  }

  close() {
    this.closed = true;
    this.listeners.clear();
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
