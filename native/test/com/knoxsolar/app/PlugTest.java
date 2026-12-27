package com.knoxsolar.app;

import static org.junit.Assert.*;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

/** The hotspot conversation, against a pretend plug on this computer. */
public class PlugTest {
    private static final InetAddress HOME = InetAddress.getLoopbackAddress();

    /** Ignores the first call, then connects back, sends a heartbeat first, and answers settings. */
    private static List<String> plug(DatagramSocket udp) {
        List<String> log = Collections.synchronizedList(new ArrayList<>());
        Thread t = new Thread(() -> {
            try {
                String ask = "";
                for (int k = 0; k < 2; k++) { DatagramPacket p = new DatagramPacket(new byte[100], 100); udp.receive(p); ask = new String(p.getData(), 0, p.getLength(), StandardCharsets.US_ASCII); }
                log.add(ask);
                String[] to = ask.replaceAll("^set>server=|;$", "").split(":");
                try (Socket s = new Socket(to[0], Integer.parseInt(to[1]))) {
                    s.getOutputStream().write(new byte[] { 0, 9, 0, 1, 0, 4, (byte) 0xFF, 1, 'h', 'i' });
                    DataInputStream in = new DataInputStream(s.getInputStream());
                    while (true) {
                        byte[] h = new byte[6]; in.readFully(h);
                        byte[] b = new byte[(h[4] & 255) << 8 | h[5] & 255]; in.readFully(b);
                        String v = new String(b, 3, b.length - 3, StandardCharsets.UTF_8);
                        log.add(b[1] + ":" + b[2] + ":" + v);
                        byte[] text = b[1] == 2 ? "[Home,-48]".getBytes(StandardCharsets.UTF_8) : new byte[0], r = new byte[10 + text.length];
                        System.arraycopy(h, 0, r, 0, 4); r[5] = (byte) (4 + text.length); r[6] = b[0]; r[7] = b[1]; r[8] = (byte) (b[2] == 99 ? 1 : 0); r[9] = b[2];
                        System.arraycopy(text, 0, r, 10, text.length);
                        s.getOutputStream().write(r);
                    }
                }
            } catch (IOException over) { /* the test is done */ }
        });
        t.setDaemon(true); t.start();
        return log;
    }

    @Test public void joinsAPlugToWifi() throws Exception {
        try (DatagramSocket far = new DatagramSocket(0, HOME); DatagramSocket udp = new DatagramSocket(0, HOME); ServerSocket door = new ServerSocket(0, 1, HOME)) {
            List<String> log = plug(far);
            try (PlugWire w = PlugWire.call(udp, door, HOME, far.getLocalPort(), HOME.getHostAddress(), 5, 400)) {
                assertEquals("[Home,-48]", w.read(49, 2000));
                w.write(41, "Home, sweet ❤", 2000);
                w.write(43, "pass,word1", 2000);
                w.write(29, "1", 2000);
                try { w.write(99, "x", 2000); fail("a refusal is an error"); } catch (IOException e) { assertEquals("refused", e.getMessage()); }
            }
            assertEquals("set>server=127.0.0.1:" + door.getLocalPort() + ";", log.get(0));
            assertEquals(List.of("2:49:", "3:41:Home, sweet ❤", "3:43:pass,word1", "3:29:1"), log.subList(1, 5));
        }
    }

    @Test public void framesMatchTheKnownRestartCommand() {
        assertArrayEquals(new byte[] { 0, 1, 0, 1, 0, 4, (byte) 0xFF, 3, 0x1D, 0x31 }, PlugWire.frame(1, 3, 29, "1"));
    }

    @Test public void silenceIsReported() throws Exception {
        try (DatagramSocket far = new DatagramSocket(0, HOME); DatagramSocket udp = new DatagramSocket(0, HOME); ServerSocket door = new ServerSocket(0, 1, HOME)) {
            PlugWire.call(udp, door, HOME, far.getLocalPort(), "127.0.0.1", 2, 80); fail();
        } catch (IOException e) { assertEquals("no-answer", e.getMessage()); }
    }

    @Test public void anEchoIsNotAnAnswer() {
        assertEquals("", PlugPlugin.answer("AT+LINK?", "AT+LINK?"));
        assertEquals("AT+LINK?:W000", PlugPlugin.answer("AT+LINK?:W000", "AT+LINK?"));
        assertEquals("\r\nAT+INTPARA:49,[Home,-48]", PlugPlugin.answer("AT+INTPARA49?\r\nAT+INTPARA:49,[Home,-48]", "AT+INTPARA49?"));
    }

    @Test public void findsTheNumberInAnAnnouncement() {
        assertEquals("W0012345678901", PlugPlugin.number("W0012345678901", null));
        assertEquals("E5000012345678", PlugPlugin.number("logger", "\u0002\u0001\u0006\u000f\u00ffE5000012345678\u0000".getBytes(StandardCharsets.ISO_8859_1)));
        assertNull(PlugPlugin.number("JBL Speaker", new byte[] { 2, 1, 6 }));
    }
}
