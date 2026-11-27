'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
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
        RTCPeerConnection: class {
            constructor(config) { this.config = config; this.remoteDescription = null; this.added = []; }
            addTransceiver() { return { sender: { replaceTrack: async track => { this.track = track; } } }; }
            async setRemoteDescription(description) { this.remoteDescription = description; }
            async addIceCandidate(candidate) { this.added.push(candidate); }
            async createOffer() { return { type: 'offer', sdp: 'offer' }; }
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
    vm.runInContext('audioContext = audioMock; voiceId = "11111111111111111111111111111111"; voiceReady = true; mqttClient = { connected: true, publish() {} };', context);
    return { context, elements, track, outputTrack };
}

test('voice peers use the public STUN server for network discovery', () => {
    const { context } = browserContext();
    const peer = context.createVoicePeer('peer');
    assert.equal(peer.pc.config.iceServers[0].urls, 'stun:stun.cloudflare.com:3478');
});

test('playback starts within the user gesture before audio context resume resolves', async () => {
    const { context } = browserContext();
    let resume;
    context.audioMock.resume = () => new Promise(resolve => { resume = resolve; });
    const peer = context.createVoicePeer('peer');
    let played = false;
    peer.audio = { play() { played = true; return Promise.resolve(); } };
    const result = context.enableVoicePlayback();
    assert.equal(played, true);
    resume();
    await result;
});

test('discovery sends one targeted offer and exchanges an answer over MQTT', async () => {
    const first = browserContext().context;
    const second = browserContext().context;
    const firstId = '11111111111111111111111111111111';
    const secondId = '22222222222222222222222222222222';
    const sent = [];
    first.publishMock = (topic, body) => {
        sent.push({ topic, data: JSON.parse(body) });
        second.receiveVoiceSignal(JSON.parse(body));
    };
    second.publishMock = (topic, body) => {
        sent.push({ topic, data: JSON.parse(body) });
        first.receiveVoiceSignal(JSON.parse(body));
    };
    vm.runInContext('mqttClient.publish = publishMock', first);
    vm.runInContext(`voiceId = "${secondId}"; mqttClient.publish = publishMock`, second);
    first.discoverVoicePeer(secondId);
    first.discoverVoicePeer(secondId);
    second.discoverVoicePeer(firstId);
    await vm.runInContext(`voicePeers.get("${secondId}").queue`, first);
    await vm.runInContext(`voicePeers.get("${firstId}").queue`, second);
    await vm.runInContext(`voicePeers.get("${secondId}").queue`, first);
    assert.deepEqual(sent.map(message => message.data.type), ['offer', 'answer']);
    assert.equal(sent[0].topic, `needy_streamer_angel_999/voice/${secondId}`);
    assert.equal(sent[1].topic, `needy_streamer_angel_999/voice/${firstId}`);
    assert.equal(vm.runInContext(`voicePeers.get("${secondId}").pc.remoteDescription.type`, first), 'answer');
});

test('MQTT joins discover peers and reconnect rebuilds voice connections', async () => {
    const first = browserContext().context;
    const second = browserContext().context;
    const firstId = '11111111111111111111111111111111';
    const secondId = '22222222222222222222222222222222';
    const clients = [];
    function connect() {
        const client = {
            connected: false, handlers: {}, topics: [],
            on(event, handler) { this.handlers[event] = handler; },
            subscribe(topics, callback) {
                this.topics = topics;
                callback(null, topics.map(topic => ({ topic, qos: 0 })));
            },
            publish(topic, body) {
                for (const recipient of clients) {
                    if (recipient.connected && recipient.topics.includes(topic)) {
                        recipient.handlers.message(topic, Buffer.from(body));
                    }
                }
            }
        };
        clients.push(client);
        return client;
    }
    for (const [context, id, name] of [[first, firstId, 'first'], [second, secondId, 'second']]) {
        context.mqtt = { connect };
        vm.runInContext(`voiceId = "${id}"; myName = "${name}"; refreshSeats = () => {}; appendSystemNotice = () => {};`, context);
        context.initMqttSync();
    }
    clients[0].connected = true;
    clients[0].handlers.connect();
    clients[1].connected = true;
    clients[1].handlers.connect();
    await vm.runInContext(`voicePeers.get("${secondId}").queue`, first);
    await vm.runInContext(`voicePeers.get("${firstId}").queue`, second);
    await vm.runInContext(`voicePeers.get("${secondId}").queue`, first);
    assert.equal(vm.runInContext(`voicePeers.get("${secondId}").pc.remoteDescription.type`, first), 'answer');
    clients[0].connected = false;
    clients[0].handlers.close();
    clients[1].handlers.message('needy_streamer_angel_999', Buffer.from(JSON.stringify({ type: 'leave', user: 'first', voiceId: firstId })));
    assert.equal(vm.runInContext('voicePeers.size', first), 0);
    assert.equal(vm.runInContext('voicePeers.size', second), 0);
    clients[0].connected = true;
    clients[0].handlers.connect();
    await vm.runInContext(`voicePeers.get("${secondId}").queue`, first);
    await vm.runInContext(`voicePeers.get("${firstId}").queue`, second);
    assert.equal(vm.runInContext(`voicePeers.get("${firstId}").pc.remoteDescription.type`, second), 'offer');
});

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
