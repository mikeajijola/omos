import http from "node:http";

const LISTEN_HOST = process.env.NEO_PROXY_HOST || "127.0.0.1";
const LISTEN_PORT = Number(process.env.NEO_PROXY_PORT || 9010);
const UPSTREAM_HOST = process.env.NEO_UPSTREAM_HOST || "neo";
const UPSTREAM_PORT = Number(process.env.NEO_UPSTREAM_PORT || 9010);
const REWRITE_HOST = `${UPSTREAM_HOST === "neo" ? "localhost" : UPSTREAM_HOST}:${UPSTREAM_PORT}`;

const server = http.createServer((req, res) => {
  const headers = { ...req.headers, host: REWRITE_HOST };
  const upstreamReq = http.request(
    {
      hostname: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.setTimeout(0);
  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" });
    }
    res.end(`Neo MCP proxy error: ${err.message}`);
  });

  req.pipe(upstreamReq);
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`neo-mcp-proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> http://${UPSTREAM_HOST}:${UPSTREAM_PORT} (Host: ${REWRITE_HOST})`);
});
