package com.knoxsolar.app;

import static org.junit.Assert.*;

import android.content.Context;
import android.graphics.Bitmap;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;

@RunWith(RobolectricTestRunner.class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = 34, qualifiers = "xxhdpi", application = android.app.Application.class)
public class WidgetTest {

    private final Context c = ApplicationProvider.getApplicationContext();

    private String serve(String status, String body) throws Exception {
        ServerSocket s = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        String[] seen = new String[1];
        Thread t = new Thread(() -> {
            try (Socket k = s.accept(); OutputStream o = k.getOutputStream()) {
                byte[] b = new byte[4096];
                seen[0] = new String(b, 0, k.getInputStream().read(b));
                o.write(("HTTP/1.1 " + status + "\r\nContent-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body).getBytes());
            } catch (Exception ignored) {}
        });
        t.start();
        WidgetState.prefs(c).edit().putString("url", "http://127.0.0.1:" + s.getLocalPort()).putString("token", "abc").commit();
        ok = WidgetWorker.fetch(c);
        t.join(3000);
        s.close();
        return seen[0];
    }

    private boolean ok;

    @Test
    public void readsThePlannerAndSurvivesFailure() throws Exception {
        assertEquals("Open the app", WidgetState.load(c).headline());
        String req = serve("200 OK", "{\"source\":\"battery\",\"battPct\":89.6,\"time\":\"15:15\",\"ageMin\":5}");
        assertTrue(req.startsWith("GET /api/now ") && req.toLowerCase().contains("authorization: bearer abc"));
        WidgetState s = WidgetState.load(c);
        assertEquals("On battery, battery 90 percent, at 3:15 pm", s.spoken());
        assertFalse(s.stale());
        serve("502 Bad Gateway", "{}");
        assertFalse(ok);
        assertEquals("keeps the last reading", 90, WidgetState.load(c).percent);
        serve("200 OK", "{\"source\":\"wapda\",\"battPct\":null,\"time\":\"00:05\",\"ageMin\":90}");
        assertEquals("No news", WidgetState.load(c).headline());
        assertEquals("since 12:05 am", WidgetState.load(c).label());
        serve("401 Unauthorized", "{}");
        assertEquals("signed out: nothing old stays on screen", "Open the app", WidgetState.load(c).headline());
        assertEquals(-1, WidgetState.load(c).percent);
    }

    @Test
    public void drawsEveryStateAtEverySize() throws Exception {
        Object[][] states = { { "solar", 96, 0 }, { "battery", 62, 0 }, { "wapda", 20, 0 }, { "battery", 24, 0 }, { "battery", 100, 200 } };
        int[][] sizes = { { 160, 160 }, { 160, 70 }, { 300, 110 }, { 110, 50 } };
        File dir = new File("build/widget");
        dir.mkdirs();
        for (Object[] st : states) for (int[] z : sizes) {
            WidgetState s = new WidgetState();
            s.connected = true; s.source = (String) st[0]; s.percent = (int) st[1]; s.time = "3:15 pm";
            s.readingAt = System.currentTimeMillis() - (int) st[2] * 60_000L;
            Bitmap b = WidgetArt.draw(c, s, z[0], z[1]);
            assertTrue(b.getByteCount() < 10_000_000);
            try (FileOutputStream f = new FileOutputStream(new File(dir, st[0] + "-" + st[1] + "-" + z[0] + "x" + z[1] + ".png"))) { b.compress(Bitmap.CompressFormat.PNG, 100, f); }
        }
        assertNotNull(WidgetArt.draw(c, new WidgetState(), 160, 110));
    }
}
