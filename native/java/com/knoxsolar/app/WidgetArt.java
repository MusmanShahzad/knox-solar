package com.knoxsolar.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import androidx.core.content.res.ResourcesCompat;

/** Draws the widget: the same tank as the app. Blue ground is free power, brick is WAPDA, grey is old news. */
final class WidgetArt {

    private WidgetArt() {}

    static Bitmap draw(Context c, WidgetState s, int wDp, int hDp) {
        float d = Math.min(c.getResources().getDisplayMetrics().density, 3f);
        int w = Math.max(1, Math.round(wDp * d)), h = Math.max(1, Math.round(hDp * d));
        Bitmap b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas g = new Canvas(b);
        Path card = new Path();
        card.addRoundRect(new RectF(0, 0, w, h), 20 * d, 20 * d, Path.Direction.CW);
        g.clipPath(card);

        boolean old = !s.connected || s.source == null || s.stale();
        boolean wapda = !old && "wapda".equals(s.source);
        g.drawColor(old ? 0xFF4A5876 : wapda ? 0xFFAF3A1C : 0xFF1B3A8C);
        if (s.percent >= 0) {
            Paint water = new Paint(Paint.ANTI_ALIAS_FLAG);
            water.setColor(old ? 0xFF66769A : wapda ? 0xFF7A2410 : 0xFF1F7C86);
            g.drawRect(0, h * (1 - s.percent / 100f), w, h, water);
        }

        Typeface head = ResourcesCompat.getFont(c, R.font.anek_head), text = ResourcesCompat.getFont(c, R.font.anek_text);
        float pad = 13 * d;
        String pct = s.percent >= 0 ? s.percent + "%" : "", label = s.label();
        boolean tall = hDp >= 95, square = tall && wDp < hDp * 1.7f;
        if (square) {
            // Picture on top, number below: readable from across the room.
            float icon = Math.min(w - 2 * pad, h * .42f);
            icon(g, s, old, pad, pad, icon);
            Paint big = fit(head, pct, w - 2 * pad, h * .4f);
            g.drawText(pct, pad, h - pad, big);
            Paint word = fit(text, label, w - 3 * pad - icon, 17 * d);
            if (word.getTextSize() >= 9 * d) g.drawText(label, 2 * pad + icon, pad + icon / 2 + word.getTextSize() * .3f, word);
        } else {
            float icon = Math.min(h - 1.4f * pad, w * .4f);
            icon(g, s, old, pad, (h - icon) / 2, icon);
            float left = pad + icon + pad * .8f, room = w - left - pad;
            boolean words = tall;
            Paint big = fit(head, pct.isEmpty() ? label : pct, room, h * (words ? .55f : .62f));
            float cap = big.getTextSize() * .66f;
            Paint word = fit(text, label, room, 17 * d);
            float block = cap + (words && !pct.isEmpty() ? word.getTextSize() * 1.25f : 0), y = (h - block) / 2;
            g.drawText(pct.isEmpty() ? label : pct, left, y + cap, big);
            if (words && !pct.isEmpty()) g.drawText(label, left, y + block, word);
        }
        return b;
    }

    /** Sun, battery (filled to its level), electricity pylon, or a question mark when there is no recent reading. */
    private static void icon(Canvas g, WidgetState s, boolean old, float x, float y, float size) {
        g.save();
        g.translate(x, y);
        g.scale(size / 100, size / 100);
        Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG), line = new Paint(Paint.ANTI_ALIAS_FLAG);
        line.setStyle(Paint.Style.STROKE);
        line.setStrokeCap(Paint.Cap.ROUND);
        line.setStrokeJoin(Paint.Join.ROUND);
        fill.setColor(0xFFFFFFFF);
        line.setColor(0xFFFFFFFF);
        if (old) {
            line.setStrokeWidth(11);
            Path q = new Path();
            q.moveTo(31, 32);
            q.cubicTo(31, 5, 71, 5, 70, 32);
            q.cubicTo(69, 49, 50, 48, 50, 66);
            g.drawPath(q, line);
            g.drawCircle(50, 88, 7.5f, fill);
        } else if ("solar".equals(s.source)) {
            fill.setColor(0xFFFFB91F);
            line.setColor(0xFFFFB91F);
            line.setStrokeWidth(9);
            g.drawCircle(50, 50, 23, fill);
            for (int k = 0; k < 8; k++) {
                double a = Math.PI * k / 4;
                g.drawLine(50 + (float) Math.cos(a) * 34, 50 + (float) Math.sin(a) * 34, 50 + (float) Math.cos(a) * 45, 50 + (float) Math.sin(a) * 45, line);
            }
        } else if ("battery".equals(s.source)) {
            line.setStrokeWidth(8);
            g.drawRoundRect(new RectF(38, 2, 62, 16), 4, 4, fill);
            g.drawRoundRect(new RectF(22, 14, 78, 96), 11, 11, line);
            fill.setColor(s.percent <= 25 ? 0xFFFFB91F : 0xFF7FE3C4);
            float full = 74 * Math.max(4, s.percent) / 100f;
            g.drawRoundRect(new RectF(30, 92 - full + 4 - 4, 70, 88), 4, 4, fill);
        } else {
            line.setStrokeWidth(7);
            Path t = new Path();
            t.moveTo(24, 96); t.lineTo(43, 34); t.lineTo(50, 4); t.lineTo(57, 34); t.lineTo(76, 96);
            t.moveTo(14, 36); t.lineTo(86, 36);
            t.moveTo(24, 19); t.lineTo(76, 19);
            t.moveTo(40, 45); t.lineTo(67, 67); t.lineTo(26, 92);
            t.moveTo(60, 45); t.lineTo(33, 67); t.lineTo(74, 92);
            t.moveTo(14, 36); t.lineTo(14, 46);
            t.moveTo(86, 36); t.lineTo(86, 46);
            g.drawPath(t, line);
        }
        g.restore();
    }

    /** White paint at `size`, shrunk until the text fits. */
    private static Paint fit(Typeface face, String text, float room, float size) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setTypeface(face);
        p.setColor(0xFFFFFFFF);
        p.setTextSize(size);
        float is = p.measureText(text);
        if (is > room && is > 0) p.setTextSize(Math.max(1, size * room / is));
        return p;
    }
}
