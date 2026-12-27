package com.knoxsolar.app;

import java.io.Closeable;
import java.io.DataInputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;

/**
 * Talks to a Wi-Fi plug over its own hotspot. The phone asks the plug, by UDP, to call back; the plug then opens a TCP
 * connection to the phone and answers questions about its numbered settings on it.
 *
 * Frame: transaction (2), device (2), length of what follows (2), address 0xFF, function, body. Function 2 reads a setting
 * (reply: status, number, text), function 3 writes one (reply: status, number). Status 0 is success.
 */
final class PlugWire implements Closeable {
    static final int UDP_PORT = 58899, TCP_PORT = 8899, READ = 2, WRITE = 3, MAX = 8192;

    private final Socket socket;
    private final DataInputStream in;
    private int turn = 0;

    private PlugWire(Socket s) throws IOException {
        socket = s;
        in = new DataInputStream(s.getInputStream());
    }

    static byte[] frame(int id, int function, int setting, String value) {
        byte[] v = value.getBytes(StandardCharsets.UTF_8), f = new byte[9 + v.length];
        int len = 3 + v.length;
        f[0] = (byte) (id >> 8); f[1] = (byte) id;
        f[3] = 1;
        f[4] = (byte) (len >> 8); f[5] = (byte) len;
        f[6] = (byte) 0xFF; f[7] = (byte) function; f[8] = (byte) setting;
        System.arraycopy(v, 0, f, 9, v.length);
        return f;
    }

    /** Asks the plug to call back, a few times because UDP can be lost, and waits for it. `door` already listens on the phone. */
    static PlugWire call(DatagramSocket udp, ServerSocket door, InetAddress plug, int udpPort, String myAddress, int tries, int waitMs) throws IOException {
        byte[] ask = ("set>server=" + myAddress + ":" + door.getLocalPort() + ";").getBytes(StandardCharsets.US_ASCII);
        door.setSoTimeout(waitMs);
        for (int k = 0; k < tries; k++) {
            udp.send(new DatagramPacket(ask, ask.length, plug, udpPort));
            try {
                Socket s = door.accept();
                // Only the plug that was asked may answer.
                if (!s.getInetAddress().equals(plug)) { s.close(); continue; }
                return new PlugWire(s);
            } catch (SocketTimeoutException again) { /* ask once more */ }
        }
        throw new IOException("no-answer");
    }

    synchronized String read(int setting, int ms) throws IOException { return exchange(READ, setting, "", ms); }

    synchronized void write(int setting, String value, int ms) throws IOException { exchange(WRITE, setting, value, ms); }

    private String exchange(int function, int setting, String value, int ms) throws IOException {
        int id = ++turn & 0xFFFF;
        socket.getOutputStream().write(frame(id, function, setting, value));
        socket.getOutputStream().flush();
        long end = System.nanoTime() + ms * 1_000_000L;
        while (true) {
            int left = (int) ((end - System.nanoTime()) / 1_000_000L);
            if (left <= 0) throw new SocketTimeoutException("no-answer");
            socket.setSoTimeout(left);
            byte[] head = new byte[6];
            in.readFully(head);
            int len = (head[4] & 0xFF) << 8 | head[5] & 0xFF;
            if (len < 2 || len > MAX) throw new IOException("bad-frame");
            byte[] body = new byte[len];
            in.readFully(body);
            // The plug also sends heartbeats and forwards the inverter's own traffic: not ours to read.
            if ((body[1] & 0xFF) != function || len < 4 || (body[3] & 0xFF) != setting) continue;
            if (body[2] != 0) throw new IOException("refused");
            return new String(body, 4, len - 4, StandardCharsets.UTF_8).replace("\u0000", "").trim();
        }
    }

    @Override public void close() throws IOException { socket.close(); }
}
