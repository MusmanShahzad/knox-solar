package com.knoxsolar.app;

import android.content.Context;
import android.content.SharedPreferences;

/** What the widget last heard from the planner. */
final class WidgetState {

    static final int STALE_MIN = 60;

    String source; // solar, battery, wapda, or null before the first answer
    int percent = -1;
    String time = "";
    long readingAt; // when the inverter took the reading, phone clock
    boolean connected;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("widget", Context.MODE_PRIVATE);
    }

    static WidgetState load(Context c) {
        SharedPreferences p = prefs(c);
        WidgetState s = new WidgetState();
        s.source = p.getString("source", null);
        s.percent = p.getInt("percent", -1);
        s.time = p.getString("time", "");
        s.readingAt = p.getLong("readingAt", 0);
        s.connected = p.contains("token");
        return s;
    }

    boolean stale() {
        return System.currentTimeMillis() - readingAt > STALE_MIN * 60_000L;
    }

    String headline() {
        if (!connected) return "Open the app";
        if (source == null) return "Checking";
        if (stale()) return "No news";
        return source.equals("wapda") ? "On WAPDA" : source.equals("solar") ? "On solar" : "On battery";
    }

    /** The one word beside the picture. */
    String label() {
        if (!connected) return "Open app";
        if (source == null) return "Wait";
        if (stale()) return "since " + time;
        return source.equals("wapda") ? "WAPDA" : source.equals("solar") ? "Solar" : "Battery";
    }

    String spoken() {
        return headline() + (percent >= 0 ? ", battery " + percent + " percent" : "") + (time.isEmpty() ? "" : ", at " + time);
    }

    /** "15:05" to "3:05 pm" */
    static String clock(String hm) {
        try {
            int h = Integer.parseInt(hm.substring(0, 2));
            return (h % 12 == 0 ? 12 : h % 12) + hm.substring(2, 5) + (h < 12 ? " am" : " pm");
        } catch (RuntimeException e) {
            return "";
        }
    }
}
