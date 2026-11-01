# Workshop rooms: one-time setup

The rooms are built and tested on this computer, but they aren't live yet. Going live needs a free Cloudflare account, which only you can create. The QR code link stays the same.

## Status (1 Nov 2026)

Steps 1 to 3 are done. The servers are live but the QR link isn't connected yet.

| Item | Address |
| --- | --- |
| Owner Dashboard | https://dwz-owner.dwz-rooms-server.workers.dev |
| Rehearsal copy (temporary) | https://dwz-rehearsal.dwz-rooms-server.workers.dev |

Owner login stays valid for 24 hours, then asks for a new code. Before going live, remove the rehearsal copy and its address from `ALLOWED_ORIGINS` in `rooms-server/wrangler.toml`.

## What you do

### 1. Create the account (about 5 minutes)

1. Go to **dash.cloudflare.com/sign-up** and sign up with your email.
2. Verify your email.
3. Tell Claude: "Cloudflare account is ready".

### 2. Log in once (about 1 minute)

Claude runs the login. A browser window opens, you click **Allow**, and Claude does the upload.

### 3. Protect the Owner Dashboard (about 10 minutes)

Claude will guide you through this in the Cloudflare dashboard:

1. Open **Workers & Pages → dwz-owner → Settings → Domains & Routes**.
2. Turn on **Cloudflare Access** for the address.
3. Allow only your email address.
4. Copy the two values Cloudflare shows (team domain and audience tag) and give them to Claude.

Cloudflare may ask for a card to activate this. The plan is meant to stay at RM0, but check the screen before you confirm.

Until these values are set, the Owner Dashboard stays closed to everyone, including you.

### 4. Rehearse before going live

Bring 5 devices, ideally on the real venue Wi-Fi. Play one room from start to finish, then try Revoke and End Workshop.

### 5. Close the old ways in

Claude will ask you before each step:

- Set the Claude backup link to private in its Share menu.
- Remove the game's code from the public GitHub repository. This can't be undone.
- Remove the unused email code lock files.

## On the day

1. Open the Owner Dashboard on your phone and log in with the PIN sent to your email.
2. Tap **Open Workshop**. Until you do, students see "The workshop is not open yet".
3. Students scan the QR code, enter a name, and create or join a room.
4. The leader accepts players. A room of 5 goes to you once everyone is ready. A room of 2 to 4 goes when the leader taps **Send to Owner for approval**.
5. Tap **Approve Room**. The leader can then start the game.
6. Every player sees the game on their own phone. Only the phone whose turn it is can press the buttons. Between turns, the leader taps to continue.
7. For an Option B dare, the player performs the dare and the other players vote on their phones. At least 50% PASS wins. The player's own phone can't vote.
8. Tap **End Workshop** when you finish. Every room locks at once.

## Rules built in

| Situation | What happens |
| --- | --- |
| Refresh or reopen the page | Back to the same game |
| Disconnected in the lobby | Seat held for 5 minutes, then released |
| Disconnected during a game | Rejoins the same seat. After about 90 seconds away, the leader can play that player's turn until they return. If the leader is gone for 5 minutes, the next player becomes leader. |
| Connection lost on the phone whose turn it is | The screen says "Reconnecting…" and the turn timer pauses. That player taps the timer to resume it. |
| Option B dare with no other player connected | The player's own phone gets the Pass and Fail buttons, so the game doesn't get stuck. |
| Game finished | Results stay readable for 30 minutes, then the room is gone |
| Revoked or rejected room | Closed for good. A new room needs new approval. |
| Room data | Deleted 30 days after the room closes. Session data is deleted at End Workshop. |

## Limits

- Every game needs internet and an approved room. The game can't be played offline or solo through the QR link.
- The server controls who can play. It doesn't re-check each move, so a technical player could still alter their own score.
- If the venue Wi-Fi blocks live connections, the app falls back to updating every 8 seconds.
