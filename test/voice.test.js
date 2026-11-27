'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createServer } = require('../server');

function messageQueue(socket) {
    const messages = [];
    const waiters = [];
    socket.on('message', raw => {
        const message = JSON.parse(raw.toString());
        const waiter = waiters.shift();
        if (waiter) waiter(message);
        else messages.push(message);
    });
    return () => messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => waiters.push(resolve));
}

test('self-hosted signaling discovers peers, relays only to the target, and announces departure', async t => {
    const server = createServer([{ urls: 'stun:example.invalid:3478' }]);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const address = `127.0.0.1:${server.address().port}`;
    const config = await fetch(`http://${address}/voice/ice-config`).then(res => res.json());
    assert.deepEqual(config.iceServers, [{ urls: 'stun:example.invalid:3478' }]);
    assert.equal((await fetch(`http://${address}/`)).status, 200);
    assert.equal((await fetch(`http://${address}/package.json`)).status, 404);

    const first = new WebSocket(`ws://${address}/voice`);
    const nextFirst = messageQueue(first);
    t.after(() => first.terminate());
    const firstWelcome = await nextFirst();
    assert.equal(firstWelcome.type, 'welcome');
    assert.deepEqual(firstWelcome.peers, []);

    const second = new WebSocket(`ws://${address}/voice`);
    const nextSecond = messageQueue(second);
    t.after(() => second.terminate());
    const secondWelcome = await nextSecond();
    assert.deepEqual(secondWelcome.peers, [firstWelcome.id]);
    assert.deepEqual(await nextFirst(), { type: 'peer-joined', id: secondWelcome.id });
    second.send(JSON.stringify({ type: 'offer', to: firstWelcome.id, from: 'spoofed', data: { sdp: 'test' } }));
    assert.deepEqual(await nextFirst(), {
        type: 'offer', from: secondWelcome.id, data: { sdp: 'test' }
    });
    second.close();
    assert.deepEqual(await nextFirst(), { type: 'peer-left', id: secondWelcome.id });
    first.close();
    await once(first, 'close');
});

function browserContext() {
    const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
    const script = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
    const elements = {
        micBtn: { dataset: {}, classList: { toggle() {}, remove() {} } },
        micVolumeSlider: { value: '50' },
        masterVolumeSlider: { value: '80' },
        chatArea: { appendChild() {}, scrollTop: 0 }
    };
    const track = { enabled: true, stop() {} };
    const outputTrack = { enabled: true, stop() {} };
    const node = () => ({ connect() {}, disconnect() {} });
    const context = {
        console, Uint8Array, Promise, Map,
        setInterval() {}, setTimeout() {},
        window: {},
        document: {
            getElementById: id => elements[id] || null,
            createElement: () => ({ classList: {}, remove() {} }),
            body: { appendChild() {} }
        },
        navigator: { mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) } },
        WebSocket: { OPEN: 1 },
        RTCPeerConnection: class {
            constructor() { this.remoteDescription = null; this.added = []; }
            addTransceiver() { return { sender: { replaceTrack: async track => { this.track = track; } } }; }
            async setRemoteDescription(description) { this.remoteDescription = description; }
            async addIceCandidate(candidate) { this.added.push(candidate); }
            async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
            async setLocalDescription(description) { this.localDescription = description; }
            close() {}
        },
        alert(message) { throw new Error(message); }
    };
    vm.createContext(context);
    vm.runInContext(script, context);
    context.audioMock = {
        resume: async () => {},
        createMediaStreamSource: node,
        createGain: () => ({ ...node(), gain: {} }),
        createAnalyser: node,
        createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [outputTrack], getTracks: () => [outputTrack] } })
    };
    vm.runInContext('audioContext = audioMock; voiceId = "self"; voiceSocket = { readyState: 1, send() {} };', context);
    return { context, elements, track, outputTrack };
}

test('WebRTC buffers early candidates and answers offers', async () => {
    const { context } = browserContext();
    const peer = context.createVoicePeer('peer');
    await context.handleVoiceSignal('peer', peer, { type: 'candidate', data: { candidate: 'early' } });
    assert.equal(peer.pc.added.length, 0);
    await context.handleVoiceSignal('peer', peer, { type: 'offer', data: { type: 'offer', sdp: 'offer' } });
    assert.equal(peer.pc.added[0].candidate, 'early');
    assert.equal(peer.pc.localDescription.type, 'answer');
});

test('microphone toggle publishes a gain-controlled track and mutes it', async () => {
    const { context, elements, track, outputTrack } = browserContext();
    const peer = context.createVoicePeer('peer');
    await context.toggleMic();
    assert.equal(peer.pc.track, outputTrack);
    assert.equal(track.enabled, true);
    assert.equal(elements.micBtn.innerText, '🎤');
    assert.equal(vm.runInContext('micGain.gain.value', context), 0.5);
    await context.toggleMic();
    assert.equal(track.enabled, false);
    assert.equal(outputTrack.enabled, false);
    assert.equal(elements.micBtn.innerText, '🔇');
    await context.toggleMic();
    assert.equal(track.enabled, true);
    assert.equal(outputTrack.enabled, true);
});

test('microphone permission failure leaves the microphone muted and allows retry', async () => {
    const { context, elements, track } = browserContext();
    const getUserMedia = context.navigator.mediaDevices.getUserMedia;
    context.navigator.mediaDevices.getUserMedia = async () => { throw new Error('Permission denied'); };
    const alerts = [];
    context.alert = message => alerts.push(message);
    await context.toggleMic();
    assert.equal(elements.micBtn.innerText, '🔇');
    assert.equal(elements.micBtn.dataset.busy, undefined);
    assert.equal(alerts.length, 1);
    context.navigator.mediaDevices.getUserMedia = getUserMedia;
    await context.toggleMic();
    assert.equal(track.enabled, true);
});
