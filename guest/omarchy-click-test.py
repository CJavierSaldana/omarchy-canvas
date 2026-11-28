#!/usr/bin/env python3
"""A small GTK 4 application for testing a desktop session."""

import os
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, Gtk


def record_first_frame(widget, clock):
    def after_paint(clock):
        clock.disconnect(handler)
        started = os.environ.get("OMARCHY_TEST_START_NS")
        if started:
            elapsed_ms = (time.time_ns() - int(started)) / 1_000_000
            print(f"GTK_FIRST_PAINT_MS={elapsed_ms:.1f}", flush=True)

    handler = clock.connect_after("after-paint", after_paint)
    return False


def show_window(app):
    if app.get_active_window():
        app.get_active_window().present()
        return

    style = Gtk.CssProvider()
    style.load_from_data(b"""
        .count { border-radius: 9px; font-size: 32px; font-weight: bold; }
        .even { background-color: #205b9b; color: white; }
        .odd { background-color: #ffb06b; color: #312013; }
    """)
    Gtk.StyleContext.add_provider_for_display(
        Gdk.Display.get_default(), style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
    )

    window = Gtk.ApplicationWindow(application=app, title="Omarchy Click Test")
    window.set_default_size(420, 300)
    content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
    content.set_halign(Gtk.Align.CENTER)
    content.set_valign(Gtk.Align.CENTER)
    count = Gtk.Label(label="0 clicks")
    count.set_size_request(270, 94)
    count.add_css_class("count")
    count.add_css_class("even")
    button = Gtk.Button(label="Add one")
    button.set_size_request(-1, 44)
    clicks = 0

    def add_one(_button):
        nonlocal clicks
        clicks += 1
        count.set_label(f"{clicks} click" if clicks == 1 else f"{clicks} clicks")
        count.remove_css_class("even" if clicks % 2 else "odd")
        count.add_css_class("odd" if clicks % 2 else "even")

    button.connect("clicked", add_one)
    content.append(count)
    content.append(button)
    window.set_child(content)
    window.add_tick_callback(record_first_frame)
    window.present()


if __name__ == "__main__":
    app = Gtk.Application(application_id="dev.omarchy.ClickTest")
    app.connect("activate", show_window)
    raise SystemExit(app.run(None))
