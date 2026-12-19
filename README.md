# Party Queue

Guests scan a QR code and add songs to your Spotify queue. No account needed for guests.

## 1. Create a Spotify app (2 minutes)
1. Go to https://developer.spotify.com/dashboard and click **Create app**.
2. Add this **Redirect URI** (must match `BASE_URL` + `/callback` exactly):
   - Testing on your computer: `http://127.0.0.1:3000/callback`
   - Party night (public URL): `https://YOUR-PUBLIC-URL/callback`
3. Tick **Web API**, save, then copy the **Client ID** and **Client secret**.
4. While the app is in development mode, add your own Spotify email under **User Management**.

## 2. Run it
```
cp .env.example .env     # fill in the ID, secret and BASE_URL
npm install
npm start
```
Open `BASE_URL`, click **Connect Spotify**, and you'll land on the QR page.

## 3. Make it reachable from guests' phones
Phones can't reach `127.0.0.1`. Pick one:
- **ngrok** (easiest): `ngrok http 3000`, then put the https URL in `.env` as `BASE_URL` and in the Spotify dashboard as a redirect URI. Restart.
- **Deploy** to Render, Railway or Fly.io. Set the same three env vars.

## Party checklist
- Host account needs **Spotify Premium** (Spotify only allows queueing for Premium).
- Open Spotify on a device and **start a song** before guests join, otherwise Spotify has no active device to queue onto.
- Parties live in server memory. If the server restarts, click Connect Spotify again for a fresh QR code.
- Change `GUEST_COOLDOWN_SECONDS` in `.env` to control how often each guest can add a song.

## Logo and intro animation
The loading animation and header use `public/logo.png`. Only the host pages (`index.html`, `host.html`) show the intro animation; the guest page (`guest.html`) skips it so guests get straight to searching.
