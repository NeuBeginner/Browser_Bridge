import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

function parseArgs(argv) {
  const args = {
    host: process.env.LOCAL_PROXY_HOST || '127.0.0.1',
    port: Number(process.env.LOCAL_PROXY_PORT || 8888),
    username: process.env.PROXY_USERNAME || 'bridge',
    password: process.env.PROXY_PASSWORD || crypto.randomBytes(16).toString('hex'),
    ngrokToken: process.env.NGROK_AUTHTOKEN || '',
    useNgrok: Boolean(process.env.NGROK_AUTHTOKEN),
    syncModal: false,
    modalSecret: process.env.MODAL_PROXY_SECRET || 'browser-proxy',
    proxyCountry: process.env.PROXY_COUNTRY || '',
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const next = argv[i + 1];
    if (token === '--host' && next) {
      args.host = next;
      i++;
    } else if (token === '--port' && next) {
      args.port = Number(next);
      i++;
    } else if (token === '--username' && next) {
      args.username = next;
      i++;
    } else if (token === '--password' && next) {
      args.password = next;
      i++;
    } else if (token === '--ngrok-token' && next) {
      args.ngrokToken = next;
      args.useNgrok = true;
      i++;
    } else if (token === '--ngrok') {
      args.useNgrok = true;
    } else if (token === '--sync-modal') {
      args.syncModal = true;
    } else if (token === '--modal-secret' && next) {
      args.modalSecret = next;
      i++;
    } else if (token === '--proxy-country' && next) {
      args.proxyCountry = next;
      i++;
    }
  }
  return args;
}

function isAuthorized(headerValue, expectedToken) {
  if (!headerValue || !headerValue.startsWith('Basic ')) {
    return false;
  }
  const provided = headerValue.slice(6).trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function startLocalProxy({ host = '127.0.0.1', port = 8888, username, password } = {}) {
  const resolvedUser = username || 'bridge';
  const resolvedPass = password || crypto.randomBytes(16).toString('hex');
  const expectedToken = Buffer.from(`${resolvedUser}:${resolvedPass}`).toString('base64');

  const server = http.createServer((req, res) => {
    if (!isAuthorized(req.headers['proxy-authorization'], expectedToken)) {
      res.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="BrowserBridge"',
        'Content-Type': 'text/plain',
      });
      res.end('Proxy Authentication Required');
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(req.url);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    delete headers['x-forwarded-for'];
    delete headers['via'];
    delete headers['forwarded'];

    const upstreamReq = http.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || 80,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      res.end(`Bad Gateway: ${err.message}`);
    });

    req.pipe(upstreamReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    if (!isAuthorized(req.headers['proxy-authorization'], expectedToken)) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
          'Proxy-Authenticate: Basic realm="BrowserBridge"\r\n' +
          '\r\n',
      );
      clientSocket.destroy();
      return;
    }

    const [targetHost, targetPortRaw] = (req.url || '').split(':');
    const targetPort = Number(targetPortRaw) || 443;

    if (!targetHost) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const serverSocket = net.connect(targetPort, targetHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        serverSocket.write(head);
      }
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });

    const closeBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!serverSocket.destroyed) serverSocket.destroy();
    };

    serverSocket.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
      closeBoth();
    });
    clientSocket.on('error', closeBoth);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        host: addr.address,
        port: addr.port,
        username: resolvedUser,
        password: resolvedPass,
      });
    });
  });
}

function syncModalSecret({ secretName, proxyHost, proxyPort, username, password, country }) {
  const kvArgs = [
    'secret',
    'create',
    secretName,
    '--force',
    `PROXY_SERVER=http://${proxyHost}:${proxyPort}`,
    `PROXY_USERNAME=${username}`,
    `PROXY_PASSWORD=${password}`,
  ];
  if (country) {
    kvArgs.push(`PROXY_COUNTRY=${country}`);
  }
  const res = spawnSync('modal', kvArgs, { stdio: 'inherit' });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`modal secret create exited with status ${res.status}`);
  }
}

// Run as CLI if executed directly
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const info = await startLocalProxy(opts);
  const countryFlag = opts.proxyCountry ? ` --proxy-country ${opts.proxyCountry}` : '';

  console.log('=== BrowserBridge Authenticated Local Proxy ===');
  console.log(`Listening on: http://${info.host}:${info.port}`);
  console.log(`Username:     ${info.username}`);
  console.log(`Password:     ${opts.syncModal ? '[generated; syncing to Modal Secret]' : info.password}`);

  if (opts.useNgrok) {
    if (!opts.ngrokToken) {
      console.error('\nERROR: --ngrok requires NGROK_AUTHTOKEN or --ngrok-token <token>');
      process.exit(1);
    }
    const { default: ngrok } = await import('@ngrok/ngrok');
    const listener = await ngrok.forward({
      addr: `${info.host}:${info.port}`,
      proto: 'tcp',
      authtoken: opts.ngrokToken,
    });
    const tcpUrl = new URL(listener.url());
    console.log(`\nngrok TCP tunnel: ${listener.url()}`);

    if (opts.syncModal) {
      syncModalSecret({
        secretName: opts.modalSecret,
        proxyHost: tcpUrl.hostname,
        proxyPort: tcpUrl.port,
        username: info.username,
        password: info.password,
        country: opts.proxyCountry,
      });
      console.log(`\nModal Secret "${opts.modalSecret}" updated.`);
    } else {
      console.log('\n1) Store proxy credentials in Modal Secret (avoid passing creds via CLI):');
      console.log(
        `modal secret create ${opts.modalSecret} --force PROXY_SERVER=http://${tcpUrl.hostname}:${tcpUrl.port} PROXY_USERNAME=${info.username} PROXY_PASSWORD=${info.password}${opts.proxyCountry ? ` PROXY_COUNTRY=${opts.proxyCountry}` : ''}`,
      );
    }

    console.log('\nRun Modal with (no credentials in CLI/logs):');
    console.log(`modal run modal_app.py --target-url https://gemini.google.com/${countryFlag}`);
  } else {
    console.log('\nLocal test command:');
    console.log(
      `node src/index.mjs https://iphey.com/ --proxy-server http://${info.username}:${info.password}@${info.host}:${info.port}${countryFlag}`,
    );
    console.log('\nSSH reverse tunnel example (via your VPS):');
    console.log(`ssh -N -R 8888:${info.host}:${info.port} user@YOUR_VPS_IP`);
    console.log('Then store in Modal Secret and run Modal:');
    console.log(
      `modal secret create ${opts.modalSecret} --force PROXY_SERVER=http://YOUR_VPS_IP:8888 PROXY_USERNAME=${info.username} PROXY_PASSWORD=${info.password}${opts.proxyCountry ? ` PROXY_COUNTRY=${opts.proxyCountry}` : ''}`,
    );
    console.log(`modal run modal_app.py --target-url https://gemini.google.com/${countryFlag}`);
  }
}
