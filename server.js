require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, '');
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const COOLDOWN_MS = (parseInt(process.env.GUEST_COOLDOWN_SECONDS, 10) || 20) * 1000;
const REDIRECT_URI = `${BASE_URL}/callback`;
const SCOPES = 'user-modify-playback-state user-read-playback-state user-read-currently-playing';

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET. Copy .env.example to .env and fill them in.');
  process.exit(1);
}

const app = express();
app.use(express.json());
// Only these files are served publicly (never serve __dirname itself: it contains .env)
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
['style.css', 'app.js', 'logo.png'].forEach(f =>
  app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f)))
);

const parties = new Map();     // partyId -> party
const pendingStates = new Set();

const basicAuth = 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');

async function tokenRequest(params) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: basicAuth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || 'Token request failed');
  return data;
}

async function accessToken(party) {
  if (Date.now() > party.expiresAt - 60000) {
    const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: party.refreshToken });
    party.token = data.access_token;
    party.expiresAt = Date.now() + data.expires_in * 1000;
    if (data.refresh_token) party.refreshToken = data.refresh_token;
  }
  return party.token;
}

async function spotify(party, method, pathAndQuery) {
  const token = await accessToken(party);
  return fetch('https://api.spotify.com/v1' + pathAndQuery, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

function getParty(req, res) {
  const party = parties.get(req.params.id);
  if (!party) res.status(404).json({ error: 'This party has ended. Ask the host for a new QR code.' });
  return party;
}

function cookie(req, name) {
  const found = (req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(name + '='));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : null;
}
function isHost(req, id, party) {
  const c = cookie(req, `pq_host_${id}`);
  return !!c && c.length === party.hostKey.length &&
    crypto.timingSafeEqual(Buffer.from(c), Buffer.from(party.hostKey));
}

// ---- Host login ----
app.get('/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.add(state);
  const url = new URL('https://accounts.spotify.com/authorize');
  url.search = new URLSearchParams({
    response_type: 'code', client_id: CLIENT_ID, scope: SCOPES, redirect_uri: REDIRECT_URI, state, show_dialog: 'true',
  });
  res.redirect(url.toString());
});

app.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error || !pendingStates.delete(state)) return res.redirect('/?error=login');
  try {
    const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
    const me = await (await fetch('https://api.spotify.com/v1/me', {
      headers: { Authorization: `Bearer ${t.access_token}` },
    })).json();
    const id = crypto.randomBytes(5).toString('hex');
    const hostKey = crypto.randomBytes(16).toString('hex');
    parties.set(id, {
      token: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000,
      hostName: me.display_name || 'the host', cooldowns: new Map(), recent: [], hostKey,
    });
    res.setHeader('Set-Cookie', `pq_host_${id}=${hostKey}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` +
      (BASE_URL.startsWith('https') ? '; Secure' : ''));
    res.redirect(`/host/${id}`);
  } catch (e) {
    console.error(e);
    res.redirect('/?error=login');
  }
});

// ---- Pages ----
app.get('/host/:id', (req, res) => res.sendFile(path.join(__dirname, 'host.html')));
app.get('/join/:id', (req, res) => res.sendFile(path.join(__dirname, 'guest.html')));

// ---- API ----
app.get('/api/party/:id/info', async (req, res) => {
  const party = getParty(req, res); if (!party) return;
  const joinUrl = `${BASE_URL}/join/${req.params.id}`;
  const qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 600, color: { dark: '#20143a', light: '#ffffff' } });
  res.json({ hostName: party.hostName, joinUrl, qr, recent: party.recent.map(({ name, artists }) => ({ name, artists })), isHost: isHost(req, req.params.id, party) });
});

app.get('/api/party/:id/now', async (req, res) => {
  const party = getParty(req, res); if (!party) return;
  try {
    const r = await spotify(party, 'GET', '/me/player/currently-playing');
    if (r.status !== 200) return res.json({ playing: null });
    const d = await r.json();
    if (!d.item) return res.json({ playing: null });
    const i = party.recent.findIndex(t => t.uri === d.item.uri);
    if (i !== -1) party.recent.splice(0, i + 1);
    res.json({ playing: { name: d.item.name, artists: d.item.artists.map(a => a.name).join(', ') } });
  } catch { res.json({ playing: null }); }
});

app.get('/api/party/:id/search', async (req, res) => {
  const party = getParty(req, res); if (!party) return;
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ tracks: [] });
  try {
    const r = await spotify(party, 'GET', `/search?type=track&limit=8&q=${encodeURIComponent(q)}`);
    if (!r.ok) return res.status(502).json({ error: 'Search failed. Try again.' });
    const d = await r.json();
    res.json({
      tracks: d.tracks.items.map(t => ({
        uri: t.uri, name: t.name, artists: t.artists.map(a => a.name).join(', '),
        image: (t.album.images[2] || t.album.images[0] || {}).url || null,
      })),
    });
  } catch { res.status(502).json({ error: 'Search failed. Try again.' }); }
});

app.post('/api/party/:id/queue', async (req, res) => {
  const party = getParty(req, res); if (!party) return;
  const { uri, name, artists, guestId } = req.body || {};
  if (!/^spotify:track:[A-Za-z0-9]+$/.test(uri || '')) return res.status(400).json({ error: 'Invalid song.' });

  const key = String(guestId || req.ip).slice(0, 64);
  const wait = (party.cooldowns.get(key) || 0) + COOLDOWN_MS - Date.now();
  if (wait > 0) return res.status(429).json({ error: `Nice pick! Wait ${Math.ceil(wait / 1000)}s before adding another.` });

  try {
    const r = await spotify(party, 'POST', `/me/player/queue?uri=${encodeURIComponent(uri)}`);
    if (r.status === 404) return res.status(409).json({ error: `Nothing is playing yet. Ask ${party.hostName} to press play in Spotify.` });
    if (r.status === 403) return res.status(403).json({ error: 'Spotify Premium is required on the host account to use the queue.' });
    if (!r.ok) return res.status(502).json({ error: 'Spotify rejected that. Try again.' });
    party.cooldowns.set(key, Date.now());
    party.recent.push({ uri, name: String(name || '').slice(0, 100), artists: String(artists || '').slice(0, 100) });
    if (party.recent.length > 50) party.recent.shift();
    res.json({ ok: true });
  } catch { res.status(502).json({ error: 'Could not reach Spotify. Try again.' }); }
});

app.post('/api/party/:id/logout', (req, res) => {
  const party = getParty(req, res); if (!party) return;
  if (!isHost(req, req.params.id, party)) return res.status(403).json({ error: 'Only the host can log out.' });
  parties.delete(req.params.id);
  res.setHeader('Set-Cookie', `pq_host_${req.params.id}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`Party Queue running at ${BASE_URL}`));