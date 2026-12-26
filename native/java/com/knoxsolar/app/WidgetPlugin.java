package com.knoxsolar.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** window.Capacitor.Plugins.Widget.connect({ url, token }): where the home-screen widget gets its data. */
@CapacitorPlugin(name = "Widget")
public class WidgetPlugin extends Plugin {

    @PluginMethod
    public void connect(PluginCall call) {
        String url = call.getString("url", "");
        if (url.isEmpty()) {
            call.reject("No address");
            return;
        }
        WidgetState.prefs(getContext()).edit().putString("url", url).putString("token", call.getString("token", "")).apply();
        if (StatusWidget.ids(getContext()).length > 0) WidgetWorker.now(getContext());
        call.resolve();
    }

    /** Signed out: forget the session and everything shown. */
    @PluginMethod
    public void disconnect(PluginCall call) {
        WidgetState.prefs(getContext()).edit().clear().apply();
        StatusWidget.paintAll(getContext());
        call.resolve();
    }
}
