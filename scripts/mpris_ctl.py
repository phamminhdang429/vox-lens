#!/usr/bin/env python3
"""Read and control active Linux MPRIS media players (Spotify, VLC, etc.) via D-Bus."""

import json
import sys
import dbus

PREFIX = "org.mpris.MediaPlayer2."
OBJ_PATH = "/org/mpris/MediaPlayer2"
PLAYER_IFACE = "org.mpris.MediaPlayer2.Player"
ROOT_IFACE = "org.mpris.MediaPlayer2"
PROPS_IFACE = "org.freedesktop.DBus.Properties"


def sort_key(item):
    bus = item["busName"].lower()
    title = item["title"].lower()
    if "spotify" in bus:
        return (0, item["identity"].lower(), bus)
    if "voxlens" in title:
        return (3, item["identity"].lower(), bus)
    if item["status"] == "Playing":
        return (1, item["identity"].lower(), bus)
    return (2, item["identity"].lower(), bus)


def read_players(bus):
    out = []
    for raw in bus.list_names():
        name = str(raw)
        if not name.startswith(PREFIX):
            continue
        try:
            obj = bus.get_object(name, OBJ_PATH)
            props = dbus.Interface(obj, PROPS_IFACE)
            try:
                identity = str(props.Get(ROOT_IFACE, "Identity"))
            except dbus.DBusException:
                identity = name[len(PREFIX):]
            p = props.GetAll(PLAYER_IFACE)
            meta = p.get("Metadata", {})
            artists = [str(a) for a in meta.get("xesam:artist", []) if str(a).strip()]
            raw_len = meta.get("mpris:length", 0)
            raw_pos = p.get("Position", 0)
            out.append({
                "busName": name,
                "identity": identity,
                "status": str(p.get("PlaybackStatus", "Stopped")),
                "title": str(meta.get("xesam:title", "")),
                "artist": ", ".join(artists),
                "album": str(meta.get("xesam:album", "")),
                "lengthSec": max(0.0, float(raw_len) / 1e6),
                "positionSec": max(0.0, float(raw_pos) / 1e6),
                "volume": max(0.0, min(1.0, float(p.get("Volume", 1.0)))),
                "canSeek": bool(p.get("CanSeek", False)),
                "canPlay": bool(p.get("CanPlay", False)),
                "canPause": bool(p.get("CanPause", False)),
                "canGoNext": bool(p.get("CanGoNext", False)),
                "canGoPrevious": bool(p.get("CanGoPrevious", False)),
                "loopStatus": str(p.get("LoopStatus", "None")),
                "trackId": str(meta.get("mpris:trackid", "")),
                "artUrl": str(meta.get("mpris:artUrl", "")),
            })
        except dbus.DBusException:
            continue
    out.sort(key=sort_key)
    return out


def control(bus, bus_name, action, value):
    if not bus_name.startswith(PREFIX):
        raise ValueError("Invalid MPRIS player name.")
    obj = bus.get_object(bus_name, OBJ_PATH)
    player = dbus.Interface(obj, PLAYER_IFACE)
    props = dbus.Interface(obj, PROPS_IFACE)

    if action == "playpause":
        player.PlayPause()
    elif action == "play":
        player.Play()
    elif action == "pause":
        player.Pause()
    elif action == "next":
        player.Next()
    elif action == "prev":
        player.Previous()
    elif action == "seek":
        target_us = dbus.Int64(max(0, int(float(value) * 1e6)))
        meta = props.Get(PLAYER_IFACE, "Metadata")
        track_id = meta.get("mpris:trackid")
        if track_id:
            player.SetPosition(dbus.ObjectPath(str(track_id)), target_us)
        else:
            cur_us = int(props.Get(PLAYER_IFACE, "Position"))
            player.Seek(dbus.Int64(int(target_us) - cur_us))
    elif action == "volume":
        vol = max(0.0, min(1.0, float(value)))
        props.Set(PLAYER_IFACE, "Volume", dbus.Double(vol))
    elif action == "loop":
        if value not in ("None", "Playlist", "Track"):
            raise ValueError("Invalid loop mode.")
        props.Set(PLAYER_IFACE, "LoopStatus", dbus.String(value))
    elif action == "open":
        uri = str(value or "").strip()
        if not uri.startswith("spotify:"):
            raise ValueError("Only spotify: URIs are supported for OpenUri.")
        player.OpenUri(dbus.String(uri))
    else:
        raise ValueError(f"Unsupported action: {action}")


def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "status"
    try:
        bus = dbus.SessionBus()
    except dbus.DBusException as exc:
        print(json.dumps({"available": False, "players": [], "error": str(exc)}, ensure_ascii=False))
        return

    if cmd == "status":
        print(json.dumps({"available": True, "players": read_players(bus)}, ensure_ascii=False))
        return

    if cmd == "control" and len(args) >= 3:
        bus_name = args[1]
        action = args[2]
        value = args[3] if len(args) >= 4 else None
        try:
            control(bus, bus_name, action, value)
            print(json.dumps({"available": True, "ok": True, "players": read_players(bus)}, ensure_ascii=False))
        except Exception as exc:
            print(json.dumps({"available": True, "ok": False, "error": str(exc)}, ensure_ascii=False))
            sys.exit(1)
        return

    print(json.dumps({"available": False, "players": [], "error": "Invalid arguments."}, ensure_ascii=False))
    sys.exit(2)


if __name__ == "__main__":
    main()
