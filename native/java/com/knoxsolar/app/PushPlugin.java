package com.knoxsolar.app;

import android.Manifest;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.messaging.FirebaseMessaging;

/** window.Capacitor.Plugins.Push: status(), enable(config), disable(). */
@CapacitorPlugin(name = "Push", permissions = @Permission(alias = "display", strings = { Manifest.permission.POST_NOTIFICATIONS }))
public class PushPlugin extends Plugin {

    private boolean allowed() {
        return androidx.core.app.NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("enabled", Push.prefs(getContext()).contains("appId"));
        r.put("allowed", allowed());
        r.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        call.resolve(r);
    }

    @PluginMethod
    public void enable(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("display") != PermissionState.GRANTED) {
            requestPermissionForAlias("display", call, "afterPermission");
            return;
        }
        register(call);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        register(call);
    }

    private void register(PluginCall call) {
        if (!allowed()) {
            call.reject("Notifications are blocked for Knox Solar", "BLOCKED");
            return;
        }
        for (String k : new String[] { "apiKey", "appId", "projectId", "senderId" }) {
            String v = call.getString(k);
            if (v == null || v.isEmpty()) {
                call.reject("Firebase settings from the PC are incomplete");
                return;
            }
        }
        Push.prefs(getContext())
            .edit()
            .putString("apiKey", call.getString("apiKey"))
            .putString("appId", call.getString("appId"))
            .putString("projectId", call.getString("projectId"))
            .putString("senderId", call.getString("senderId"))
            .apply();
        try {
            Push.start(getContext());
            FirebaseMessaging fm = FirebaseMessaging.getInstance();
            fm.setAutoInitEnabled(true);
            fm.getToken().addOnCompleteListener(task -> {
                if (!task.isSuccessful() || task.getResult() == null) {
                    Exception e = task.getException();
                    Push.prefs(getContext()).edit().clear().apply();
                    call.reject("Firebase did not register this phone: " + (e == null ? "unknown error" : e.getMessage()));
                    return;
                }
                JSObject r = new JSObject();
                r.put("token", task.getResult());
                call.resolve(r);
            });
        } catch (RuntimeException e) {
            Push.prefs(getContext()).edit().clear().apply();
            call.reject("Firebase could not start: " + e.getMessage());
        }
    }

    @PluginMethod
    public void disable(PluginCall call) {
        boolean on = Push.prefs(getContext()).contains("appId");
        Push.prefs(getContext()).edit().clear().apply();
        if (!on) {
            call.resolve();
            return;
        }
        try {
            FirebaseMessaging fm = FirebaseMessaging.getInstance();
            fm.setAutoInitEnabled(false);
            fm.deleteToken().addOnCompleteListener(t -> call.resolve());
        } catch (RuntimeException e) {
            call.resolve();
        }
    }
}
