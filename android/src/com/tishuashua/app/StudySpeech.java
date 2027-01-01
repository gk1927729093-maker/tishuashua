package com.tishuashua.app;

import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.widget.Toast;
import java.util.Locale;
import java.util.Set;

/** 只在用户开启朗读后初始化，不把题干发给需要联网的语音。所有状态在主线程切换。 */
final class StudySpeech {
    private final Context context;
    private final Runnable finished;
    private final Handler main = new Handler(Looper.getMainLooper());
    private TextToSpeech engine;
    private boolean ready, closed;
    private String waiting;
    private int sequence;
    private String live;
    private volatile boolean available;

    StudySpeech(Context activity, Runnable finished) {
        this.context = activity.getApplicationContext();
        this.finished = finished;
        refresh();
    }

    void refresh() {
        try {
            Intent tts = new Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE);
            available = !context.getPackageManager().queryIntentServices(tts, 0).isEmpty();
        } catch (RuntimeException ignored) { available = false; }
    }

    boolean available() { return available; }

    void speak(String text) {
        if (closed || !available || text == null || text.trim().isEmpty()) { finished.run(); return; }
        stop();
        waiting = text.trim();
        if (engine != null) {
            if (ready) play();
            return;
        }
        try {
            engine = new TextToSpeech(context, result -> main.post(() -> initialized(result)));
        } catch (RuntimeException ex) { failed("系统朗读暂时不可用，请检查语音引擎。"); }
    }

    private void initialized(int status) {
        if (closed || engine == null) return;
        if (status != TextToSpeech.SUCCESS) {
            release();
            if (waiting != null) failed("语音引擎初始化失败，请检查系统朗读设置。");
            return;
        }
        engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String id) { }
            @Override public void onDone(String id) { main.post(() -> complete(id, false)); }
            @Override public void onError(String id) { main.post(() -> complete(id, true)); }
            @Override public void onStop(String id, boolean interrupted) { main.post(() -> complete(id, false)); }
        });
        ready = true;
        if (waiting != null) play();
    }

    private Voice offline(String text) {
        int english = 0, han = 0;
        for (int i=0; i<text.length(); i++) {
            char c = text.charAt(i);
            if (c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') english++;
            else if (c >= '\u3400' && c <= '\u9fff') han++;
        }
        Locale wanted = english > 2*han ? Locale.US : Locale.SIMPLIFIED_CHINESE;
        Set<Voice> voices = engine.getVoices();
        if (voices == null) return null;
        Voice best = null;
        int score = -1;
        for (Voice voice : voices) {
            if (voice == null || voice.isNetworkConnectionRequired() || voice.getLocale() == null) continue;
            if (voice.getFeatures() != null && voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
            Locale locale = voice.getLocale();
            int priority = locale.equals(wanted) ? 4 : locale.getLanguage().equals(wanted.getLanguage()) ? 3 :
                locale.getLanguage().equals(Locale.CHINESE.getLanguage()) ? 2 :
                locale.getLanguage().equals(Locale.ENGLISH.getLanguage()) ? 1 : 0;
            if (priority > score && priority > 0) { best = voice; score = priority; }
        }
        return best;
    }

    private void play() {
        String value = waiting;
        waiting = null;
        try {
            Voice voice = offline(value);
            if (voice == null || engine.setVoice(voice) != TextToSpeech.SUCCESS) {
                failed("未找到可用的中英文离线语音，请先在系统设置安装语音包。");
                return;
            }
            int limit = TextToSpeech.getMaxSpeechInputLength() - 1;
            for (int i=0; i<value.length();) {
                int end = Math.min(i + limit, value.length());
                if (end < value.length() && Character.isHighSurrogate(value.charAt(end - 1))) end--;
                live = Integer.toString(++sequence);
                if (engine.speak(value.substring(i,end), i == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD,
                        null, live) != TextToSpeech.SUCCESS) {
                    failed("无法朗读这道题，请检查系统离线语音包。");
                    return;
                }
                i = end;
            }
        } catch (RuntimeException ex) { failed("系统朗读已停止，请检查离线语音包。"); }
    }

    private void complete(String id, boolean error) {
        if (closed || live == null || !live.equals(id)) return;
        if (error) { failed("朗读失败，请检查系统离线语音包。"); return; }
        live = null;
        finished.run();
    }

    private void failed(String message) {
        stop();
        if (!closed) {
            Toast.makeText(context, message, Toast.LENGTH_SHORT).show();
            finished.run();
        }
    }

    void stop() {
        waiting = null;
        live = null;
        if (engine != null && ready) try { engine.stop(); } catch (RuntimeException ignored) { }
    }

    private void release() {
        if (engine != null) try { engine.shutdown(); } catch (RuntimeException ignored) { }
        engine = null;
        ready = false;
    }

    void close() {
        closed = true;
        stop();
        release();
        main.removeCallbacksAndMessages(null);
    }
}
