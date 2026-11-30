package com.spotify.offline;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.view.View;
import android.view.animation.LinearInterpolator;

public class SoundwaveView extends View {

    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF rect = new RectF();
    private boolean isPlaying = true;
    private ValueAnimator animator;
    private float phase = 0f;

    public SoundwaveView(Context context) {
        super(context);
        init();
    }

    public SoundwaveView(Context context, AttributeSet attrs) {
        super(context, attrs);
        init();
    }

    private void init() {
        animator = ValueAnimator.ofFloat(0f, (float) (2 * Math.PI));
        animator.setDuration(1100);
        animator.setRepeatCount(ValueAnimator.INFINITE);
        animator.setInterpolator(new LinearInterpolator());
        animator.addUpdateListener(animation -> {
            phase = (float) animation.getAnimatedValue();
            invalidate();
        });
        if (isPlaying) {
            animator.start();
        }
    }

    public void setPlaying(boolean playing) {
        this.isPlaying = playing;
        if (playing) {
            if (animator != null && !animator.isRunning()) {
                animator.start();
            }
        } else {
            if (animator != null && animator.isRunning()) {
                animator.cancel();
            }
            invalidate();
        }
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);

        int w = getWidth();
        int h = getHeight();
        if (w == 0 || h == 0) return;

        // Warm amber-orange gradient matching Dynamic Island screenshot
        LinearGradient gradient = new LinearGradient(
                0, 0, 0, h,
                0xFFFFB300, 0xFFFF5722,
                Shader.TileMode.CLAMP
        );
        paint.setShader(gradient);

        float density = getResources().getDisplayMetrics().density;
        float barWidth = 1.8f * density;
        float barGap = 1.6f * density;
        int barCount = 4;
        float totalWidth = (barCount * barWidth) + ((barCount - 1) * barGap);
        float startX = (w - totalWidth) / 2f;

        float[] baseFactors = {0.45f, 0.95f, 0.60f, 0.80f};
        float[] speedMultipliers = {1.3f, 1.0f, 1.4f, 0.9f};

        for (int i = 0; i < barCount; i++) {
            float barHeight;
            if (isPlaying) {
                float wave = (float) Math.sin((phase * speedMultipliers[i]) + (i * 1.0f));
                float normWave = (wave + 1f) / 2f;
                barHeight = (h * 0.25f) + (h * 0.72f * baseFactors[i] * (0.35f + 0.65f * normWave));
            } else {
                barHeight = h * 0.25f * baseFactors[i];
            }

            float left = startX + (i * (barWidth + barGap));
            float top = (h - barHeight) / 2f;
            float right = left + barWidth;
            float bottom = top + barHeight;

            rect.set(left, top, right, bottom);
            canvas.drawRoundRect(rect, barWidth / 2f, barWidth / 2f, paint);
        }
    }

    @Override
    protected void onDetachedFromWindow() {
        super.onDetachedFromWindow();
        if (animator != null) {
            animator.cancel();
        }
    }
}
