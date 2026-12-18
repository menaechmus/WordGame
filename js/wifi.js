// A Wi-Fi game between phones, without the page: who sits where, what each
// phone may see, and the messages between the host and the others. The host
// keeps the real game (game.js), and the page runs every move through it;
// this file only checks who sent what, and passes it on. The links come
// from net.js, or from its linkPair() in the tests.
//
// Messages are objects { t, ... }:
//   guest to host   hello { name, token, version }, play { tiles },
//                   swap { ids }, pass, hint, bye
//   host to guest   lobby { seat, host, players },
//                   state { seat, host, game, away, backup },
//                   refused { message }, denied { why, version },
//                   closed { why }
// `host` is the seat of the host's phone. `backup` is what that phone may
// not see, scrambled, so that it can carry the game on should the host's
// phone be lost (restoreGame).

import { TILES, RACK_SIZE } from './tiles.js';
import { SQUARES } from './board.js';

export const MAX_PLAYERS = 4;
export const NAME_LENGTH = 12;
export const HIDDEN = -1; // a tile this phone may not see
const QUIET_MS = 8000; // a link that has heard nothing for this long has most likely gone

// A name as typed: single spaces, trimmed, no longer than the menu allows.
export const cleanName = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_LENGTH);

// "Alex" a second time becomes "Alex 2", so that every chip, move and
// statistic names one person.
function uniqueName(name, taken) {
  const used = new Set(taken.map(other => other.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, NAME_LENGTH - String(n).length - 1)} ${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

const isTile = id => Number.isInteger(id) && id >= 0 && id < TILES.length;
const isSquare = index => Number.isInteger(index) && index >= 0 && index < SQUARES;

// A guest's move rebuilt from only what it should hold, or null. The game's
// own checks (game.js) then decide whether it is allowed.
export function cleanMove(message) {
  const { t, tiles, ids } = message ?? {};
  if (t === 'play') {
    if (!Array.isArray(tiles) || !tiles.length || tiles.length > RACK_SIZE) return null;
    const clean = tiles.map(tile => ({ index: tile?.index, id: tile?.id, letter: tile?.letter }));
    const ok = clean.every(tile => isSquare(tile.index) && isTile(tile.id) && typeof tile.letter === 'string' && /^[A-Z]$/.test(tile.letter));
    return ok ? { t, tiles: clean } : null;
  }
  if (t === 'swap') return Array.isArray(ids) && ids.length && ids.length <= RACK_SIZE && ids.every(isTile) ? { t, ids: [...ids] } : null;
  if (t === 'pass' || t === 'hint') return { t };
  return null;
}

// What `seat` may see of the game. The others' racks and the bag become
// HIDDEN tiles, so how many each holds still shows; only `seat`'s own draws
// are told; and the host's notes on the seats stay with the host.
export function seatView(game, seat) {
  const view = JSON.parse(JSON.stringify(game));
  view.players.forEach((player, i) => {
    if (i !== seat) player.rack = player.rack.map(() => HIDDEN);
  });
  view.bag = view.bag.map(() => HIDDEN);
  view.events = view.events.map(event => (event.drawn && event.player !== seat ? { ...event, drawn: [] } : event));
  delete view.net;
  return view;
}

// ROT47: every printable character but the space becomes another, so that
// a backup cannot be read at a glance; the same again turns it back. It
// hides nothing from anyone who sets out to look.
export const scramble = text => String(text).replace(/[!-~]/g, ch => String.fromCharCode(33 + ((ch.charCodeAt(0) - 33 + 47) % 94)));

// What seatView hides, for the guests' recovery saves: every rack and the
// bag, in order.
export const backupOf = game => scramble(JSON.stringify({ racks: game.players.map(player => player.rack), bag: game.bag }));

// The whole game again, from a phone's own view of it and the backup that
// came with that view, for that phone to carry the game on as its host.
// The phone's own rack keeps its own order. Null if the backup does not fit
// the view.
export function restoreGame(view, backup, seat) {
  let hidden = null;
  try {
    hidden = JSON.parse(scramble(backup));
  } catch {
    return null;
  }
  const { racks, bag } = hidden ?? {};
  const fits = (tiles, shown) => Array.isArray(tiles) && tiles.length === shown.length && tiles.every(isTile);
  if (!Array.isArray(racks) || racks.length !== view.players.length || !fits(bag, view.bag)) return null;
  if (!view.players.every((player, i) => fits(racks[i], player.rack))) return null;
  const game = JSON.parse(JSON.stringify(view));
  game.players.forEach((player, i) => {
    player.rack = i === seat ? keepOrder(racks[i], view.players[i].rack) : [...racks[i]];
  });
  game.bag = [...bag];
  return game;
}

// A guest's own order for its rack survives each new state: the tiles it
// still holds stay where it put them, and new ones go on the end.
export function keepOrder(rack, before) {
  const kept = before.filter(id => rack.includes(id));
  return [...kept, ...rack.filter(id => !kept.includes(id))];
}

// Whether a state from the host is one this phone has already: the same
// game, as many moves, the same phase. It is sent again when someone joins,
// comes back or drops out, so that every phone knows who is there.
export const sameState = (game, next) =>
  Boolean(game) && game.id === next.id && game.moves.length === next.moves.length && game.phase === next.phase;

// Why the host turned this phone away, in words.
export function deniedText({ why, version }, ours) {
  if (why === 'version') return `This phone has version ${ours} of the game and the host’s has ${version}. Reload the page on the older one, then join again.`;
  if (why === 'full') return `That game already has ${MAX_PLAYERS} players.`;
  if (why === 'started') return 'That game has already started.';
  return 'Type your name first.';
}

// ---- The host -------------------------------------------------------------

// The host's own seat is marked `me`: at first the first seat, and the
// others sit in the order they joined. The host may also seat computer
// players, { ai: true, level }, which play from the host's phone and so are
// always there. `seats` are a saved game's, as `saved()` gave them, when the
// game is reopened, or carried on from a guest's phone: its people then
// count as away until they come back. A game saved before the mark existed
// was hosted from its first seat.
//
// onmove(seat, move) hears each guest's move (cleaned, see cleanMove); the
// page runs it, then calls share() or refuse(). onchange({ seat, joined })
// hears of anyone joining, coming back or dropping out.
export function createHost({ name, version, seats = null, quietMs = QUIET_MS, onmove, onchange = () => {} }) {
  let started = Boolean(seats);
  let ended = false;
  const mine = seats ? Math.max(0, seats.findIndex(seat => seat.me)) : 0;
  let list = (seats ?? [{ name, token: null }]).map((seat, i) => ({
    name: cleanName(seat.name) || 'Host',
    token: seat.token ?? null,
    link: null,
    ...(i === mine ? { me: true } : {}),
    ...(seat.ai ? { ai: true, level: seat.level } : {}),
  }));

  const here = seat => Boolean(seat.me || seat.ai || seat.link);
  // A person's seat, which a returning phone may take back.
  const theirs = seat => !seat.me && !seat.ai;
  const seatOf = link => list.findIndex(seat => seat.link === link);
  const self = () => list.findIndex(seat => seat.me);
  // A link that has heard nothing for a while has most likely gone, though
  // it has not timed out yet: its phone may be back on a new one.
  const quiet = link => Date.now() - (link.heard ?? 0) > quietMs;

  function sendLobby() {
    const players = host.players();
    list.forEach((seat, i) => seat.link?.send({ t: 'lobby', seat: i, host: self(), players }));
  }

  // The guest hangs up once it has read why; this is in case it does not.
  function deny(link, why) {
    link.send({ t: 'denied', why, version });
    setTimeout(() => link.close(), 3000);
  }

  // A returning player is known by the token its tab keeps, or else, once
  // the game has started, by its name on a seat whose phone has gone, or
  // whose link has gone quiet.
  function hello(link, message) {
    const name = cleanName(message.name);
    const token = typeof message.token === 'string' ? message.token.slice(0, 40) : '';
    if (message.version !== version) return deny(link, 'version');
    if (!name || !token) return deny(link, 'name');
    let seat = list.findIndex(other => theirs(other) && other.token === token);
    if (seat < 0 && started) {
      seat = list.findIndex(other => theirs(other) && (!other.link || quiet(other.link)) && other.name.toLowerCase() === name.toLowerCase());
    }
    if (seat < 0) {
      if (started) return deny(link, 'started');
      if (list.length >= MAX_PLAYERS) return deny(link, 'full');
      list.push({ name: uniqueName(name, list.map(other => other.name)), token, link: null });
      seat = list.length - 1;
    }
    const old = list[seat].link;
    Object.assign(list[seat], { link, token });
    if (old && old !== link) {
      old.onclose = null;
      old.close();
    }
    link.onmessage = next => heard(link, next);
    if (!started) sendLobby();
    onchange({ seat, joined: true });
  }

  function heard(link, message) {
    const seat = seatOf(link);
    if (seat < 0 || ended) return;
    if (message.t === 'bye') {
      link.close();
      return;
    }
    const move = started ? cleanMove(message) : null;
    if (move) onmove(seat, move);
  }

  // In the lobby a player who drops out loses the seat; in a game it is kept
  // for them.
  function dropped(link) {
    const seat = seatOf(link);
    if (seat < 0) return;
    list[seat].link = null;
    if (!started) {
      list.splice(seat, 1);
      sendLobby();
    }
    onchange({ seat, joined: false });
  }

  const host = {
    get started() {
      return started;
    },
    // The host's own seat.
    get seat() {
      return self();
    },
    // A link from net.js. The guest says hello first. Once the game has
    // ended, nobody new is let in.
    attach(link) {
      if (ended) {
        link.close();
        return;
      }
      link.onmessage = message => {
        if (message.t === 'hello' && !ended) hello(link, message);
      };
      link.onclose = () => dropped(link);
    },
    players: () => list.map(seat => ({ name: seat.name, here: here(seat), ...(seat.ai ? { ai: true, level: seat.level } : {}) })),
    away: () => list.map(seat => !here(seat)),
    // A computer player, in the lobby, named after its level: "Guru", or
    // "Guru 2" for a second one. False when there is no room.
    addComputer(level) {
      if (started || list.length >= MAX_PLAYERS) return false;
      const name = uniqueName(`${level[0].toUpperCase()}${level.slice(1)}`, list.map(seat => seat.name));
      list.push({ name, token: null, link: null, ai: true, level });
      sendLobby();
      onchange({ seat: list.length - 1, joined: true });
      return true;
    },
    // Takes a computer player out of the lobby again.
    removeComputer(seat) {
      if (started || !list[seat]?.ai) return false;
      list.splice(seat, 1);
      sendLobby();
      onchange({ seat, joined: false });
      return true;
    },
    // Back to the lobby, for another game: whoever has gone loses their
    // seat, and new players may join again.
    reopen() {
      list = list.filter(here);
      started = false;
      sendLobby();
    },
    // Starts the game with everyone in the lobby, as newGame() takes them.
    begin() {
      list = list.filter(here);
      started = true;
      return list.map(({ name, ai, level }) => (ai ? { name, ai, level } : { name }));
    },
    // For the saved game, so that it can be reopened: names and tokens, the
    // host's own seat, and the computers' levels.
    saved: () => list.map(({ name, token, me, ai, level }) => ({ name, token, ...(me ? { me } : {}), ...(ai ? { ai, level } : {}) })),
    // Each guest's own view of the game, who is there, and the backup.
    share(game) {
      const away = host.away();
      const backup = backupOf(game);
      const seat = self();
      list.forEach((each, i) => each.link?.send({ t: 'state', seat: i, host: seat, game: seatView(game, i), away, backup }));
    },
    refuse(seat, message) {
      list[seat]?.link?.send({ t: 'refused', message });
    },
    // Ends the Wi-Fi game for everyone.
    close(why = 'ended') {
      ended = true;
      for (const seat of list) {
        const { link } = seat;
        if (!link) continue;
        seat.link = null;
        link.onclose = null;
        link.send({ t: 'closed', why });
        setTimeout(() => link.close(), 500);
      }
    },
  };
  return host;
}

// ---- A guest ----------------------------------------------------------------

// connect() gives a link to the host: net.js joinRoom, or a test's. join()
// resolves when the host first answers (with the lobby or the game), or
// rejects with an error whose message can be shown. After that a lost link
// is dialled again every `retryMs`, until it is back or the host says no.
//
// A phone coming back to a game it was in `persist`s: join() keeps dialling
// until the host answers, however long it is away, and a seat still held by
// the phone's old link (which the host has not given up on yet) is asked
// for again in a moment. Only another version, a full game, a missing name
// or the host ending the game stop it.
//
// onmessage(message) hears lobby, state, refused, denied and closed, and
// onlink(up) hears the link go and come back.
export function createGuest({ name, token, version, connect, persist = false, onmessage = () => {}, onlink = () => {}, retryMs = 3000 }) {
  let link = null;
  let up = false;
  let stopped = false;
  let dialling = false;
  let retry = 0;
  let waiting = null; // join()'s promise, until the host first answers

  const answered = (error = null) => {
    if (!waiting) return;
    const { resolve, reject } = waiting;
    waiting = null;
    if (error) {
      guest.stop();
      reject(error);
    } else resolve();
  };

  const again = () => {
    clearTimeout(retry);
    if (!stopped) retry = setTimeout(dial, retryMs);
  };

  function hear(message) {
    if (message.t === 'lobby' || message.t === 'state') {
      if (!up) {
        up = true;
        onlink(true);
      }
      answered();
    } else if (message.t === 'denied' && persist && message.why === 'started') {
      link?.close(); // and dial again
      return;
    } else if (message.t === 'denied' || message.t === 'closed') {
      const first = Boolean(waiting);
      answered(message.t === 'denied' ? new Error(deniedText(message, version)) : Object.assign(new Error('The host ended the game.'), { closed: true }));
      guest.stop();
      if (first) return;
    }
    onmessage(message);
  }

  async function dial() {
    clearTimeout(retry);
    if (stopped || dialling) return;
    dialling = true;
    let next;
    try {
      next = await connect();
    } catch (error) {
      dialling = false;
      if (waiting && !persist) answered(error);
      else again();
      return;
    }
    dialling = false;
    if (stopped) {
      next.close();
      return;
    }
    link = next;
    link.onmessage = hear;
    link.onclose = () => {
      if (link !== next) return;
      link = null;
      if (up) {
        up = false;
        onlink(false);
      }
      if (waiting && !persist) answered(new Error('Lost touch with the host. Try again.'));
      else again();
    };
    link.send({ t: 'hello', name, token, version });
  }

  const guest = {
    get connected() {
      return up;
    },
    join() {
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        dial();
      });
    },
    // Dials now, rather than when the next try was due: the page is back.
    nudge() {
      if (!stopped && !link && !dialling) dial();
    },
    // False when there is no link to send it on.
    send(message) {
      if (!up || !link) return false;
      link.send(message);
      return true;
    },
    // No more dialling, and the link hung up.
    stop() {
      stopped = true;
      clearTimeout(retry);
      const old = link;
      link = null;
      up = false;
      if (old) {
        old.onclose = null;
        old.close();
      }
    },
    leave() {
      link?.send({ t: 'bye' });
      guest.stop();
    },
  };
  return guest;
}
