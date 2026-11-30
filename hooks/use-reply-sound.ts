'use client';
import { useCallback, useEffect, useRef } from 'react';

// Message Chime by Slap Alert, CC0 1.0. https://slapalert.com/sounds/message-chime
const soundUrl = '/agent-reply.mp3';

export function useReplySound(enabled: boolean) {
  const context = useRef<AudioContext | null>(null);
  const buffer = useRef<Promise<AudioBuffer> | null>(null);

  const prepare = useCallback(async () => {
    const audio = (context.current ??= new AudioContext());
    const resumed = audio.state === 'running' ? undefined : audio.resume();
    buffer.current ??= fetch(soundUrl)
      .then((response) => {
        if (!response.ok) throw new Error('Audio unavailable');
        return response.arrayBuffer();
      })
      .then((bytes) => audio.decodeAudioData(bytes))
      .catch((error) => {
        buffer.current = null;
        throw error;
      });
    await Promise.all([resumed, buffer.current]);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // Unlock during a gesture so a reply can sound after switching tabs.
    const unlock = () => {
      if (context.current?.state !== 'running' || !buffer.current)
        void prepare().catch(() => {});
    };
    window.addEventListener('click', unlock, true);
    window.addEventListener('keydown', unlock, true);
    return () => {
      window.removeEventListener('click', unlock, true);
      window.removeEventListener('keydown', unlock, true);
    };
  }, [enabled, prepare]);

  useEffect(
    () => () => {
      void context.current?.close().catch(() => {});
      context.current = null;
      buffer.current = null;
    },
    [],
  );

  return useCallback(
    async (preview = false) => {
      try {
        if (preview) await prepare();
        const audio = context.current;
        const clip = await buffer.current;
        if (!audio || audio.state !== 'running' || !clip) return false;
        const source = audio.createBufferSource();
        const gain = audio.createGain();
        source.buffer = clip;
        gain.gain.value = 0.32;
        source.connect(gain).connect(audio.destination);
        source.start();
        return true;
      } catch {
        return false;
      }
    },
    [prepare],
  );
}
