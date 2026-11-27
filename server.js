'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');

function createServer(iceServers = []) {
    const files = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/index.html': ['index.html', 'text/html; charset=utf-8'],
        '/ios.mobileconfig': ['ios.mobileconfig', 'application/x-apple-aspen-config']
    };
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        if (req.method !== 'GET') {
            res.writeHead(405).end();
        } else if (pathname === '/voice/ice-config') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ iceServers }));
        } else if (files[pathname]) {
            const [file, type] = files[pathname];
            fs.readFile(path.join(__dirname, file), (err, contents) => {
                if (err) {
                    console.error('Unable to serve', file, err);
                    res.writeHead(500).end('Internal server error');
                    return;
                }
                res.writeHead(200, { 'Content-Type': type });
                res.end(contents);
            });
        } else {
            res.writeHead(404).end('Not found');
        }
    });
    const sockets = new WebSocketServer({ server, path: '/voice', maxPayload: 65536 });
    const peers = new Map();
    const send = (socket, data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
    };
    sockets.on('connection', socket => {
        const id = randomUUID();
        send(socket, { type: 'welcome', id, peers: [...peers.keys()] });
        for (const peer of peers.values()) send(peer, { type: 'peer-joined', id });
        peers.set(id, socket);
        socket.on('message', raw => {
            let message;
            try {
                message = JSON.parse(raw.toString());
            } catch (err) {
                console.warn('Invalid voice signaling message:', err.message);
                return;
            }
            if (!message || typeof message !== 'object' ||
                !['offer', 'answer', 'candidate'].includes(message.type) ||
                typeof message.to !== 'string' || !message.data || typeof message.data !== 'object') return;
            const target = peers.get(message.to);
            if (target && target !== socket) send(target, { type: message.type, from: id, data: message.data });
        });
        socket.on('error', err => console.error('Voice socket error:', err.message));
        socket.on('close', () => {
            peers.delete(id);
            for (const peer of peers.values()) send(peer, { type: 'peer-left', id });
        });
    });
    return server;
}

if (require.main === module) {
    let iceServers;
    try {
        iceServers = JSON.parse(process.env.ICE_SERVERS_JSON || '[]');
        if (!Array.isArray(iceServers)) throw new Error('ICE_SERVERS_JSON must be an array');
    } catch (err) {
        console.error('Invalid ICE_SERVERS_JSON:', err.message);
        process.exit(1);
    }
    const port = Number(process.env.PORT || 3000);
    createServer(iceServers).listen(port, () => console.log(`Angel room listening on port ${port}`));
}

module.exports = { createServer };
