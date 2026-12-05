# Online play: manual test checklist

Run before each release. Record the date, build version (`#app-version`), browsers and result per line.
Use two real browsers or devices; automated tests use fake WebRTC and do not replace this.

| # | Case | How | Expected result |
|---|------|-----|-----------------|
| a | Two browsers, same machine | Two profiles (or one normal + one private window). A: Online → Host (public, British, White). B: Online → Join. | Both start the game; A is White, B is Black; each sees the other's name in the chat header; moves appear on both boards within about 1 s. |
| b | Desktop + phone, same Wi-Fi | Same as (a) with a phone. | Connects; moves sync; the layout is usable on the phone. |
| c | Desktop Wi-Fi + phone on mobile data | Phone with Wi-Fi off. | Connects if the NATs allow it. If it fails, note it (this is the case TURN is meant to fix). |
| d | Private game by invite link | A: Host, visibility "Private", copy the link. B opens the link in a **fresh tab**. | B lands in the lobby by itself ("Joining your friend's game…") and the game starts. The game is not listed in the public lobby. |
| e | Quick match | A hosts a public game. B presses Quick match. | B joins A's game; the listing disappears from the lobby. |
| f | Resign / draw / rematch | f1: click Resign once. f2: confirm. f3: offer a draw, decline, offer again, accept. f4: after a game press Rematch. | f1: no resignation yet, "Resign the game?" with Yes/No appears and reverts by itself after about 5 s. f2: opponent sees the win. f3: both see a draw. f4: the dialog shows "Waiting for your opponent…" and the button is disabled; the opponent's dialog shows "Your opponent proposes a rematch." with an Accept button; colours swap. |
| g | Close the tab mid-game | Close A's tab. | B sees "Your opponent seems to be disconnected…"; after 60 s "Claim the win" appears and works. |
| h | Language switch | Switch FR/EN in Options while a lobby/game is open. | Text changes (known gap: lobby and controls only refresh on re-open until step U12). |
| i | Copy invite link | Host a private game, press "Copy invite link". Repeat with clipboard permission denied. | A neutral (non-red) "Link copied" message. With clipboard denied: the field is selected and a "press Ctrl+C" hint appears. A Share button is visible only where `navigator.share` exists. |
