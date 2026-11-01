# Workshop rooms: one-time setup

The rooms are built and tested on this computer, but they aren't live yet. Going live needs a free Cloudflare account, which only you can create. The QR code link stays the same.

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
6. The game runs on the leader's device, as it does today. The other phones show a live scoreboard.
7. Tap **End Workshop** when you finish. Every room locks at once.

## Rules built in

| Situation | What happens |
| --- | --- |
| Refresh or reopen the page | Back to the same game |
| Disconnected in the lobby | Seat held for 5 minutes, then released |
| Disconnected during a game | Rejoins as a viewer. If the leader is gone for 5 minutes, the next player takes over the game. |
| Connection lost on the leader's device | The screen says "Reconnecting…" and the turn timer pauses. The leader taps the timer to resume it. |
| Game finished | Results stay readable for 30 minutes, then the room is gone |
| Revoked or rejected room | Closed for good. A new room needs new approval. |
| Room data | Deleted 30 days after the room closes. Session data is deleted at End Workshop. |

## Limits

- Every game needs internet and an approved room. The game can't be played offline or solo through the QR link.
- The server controls who can play. It doesn't re-check each move, so a technical player could still alter their own score.
- If the venue Wi-Fi blocks live connections, the app falls back to updating every 8 seconds.
