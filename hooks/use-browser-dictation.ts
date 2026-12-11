'use client';

import { useLanguage } from '@/components/language';

import { useLayoutEffect, useRef, useState } from 'react';

type RecognitionResult = {
  isFinal: boolean;
  0: { transcript: string };
};

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type RecognitionWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

type Recording = {
  recognition: Recognition;
  finalText: string;
  interimText: string;
  send: boolean;
  stopTimeout: number | null;
};

type Capture = { phase: 'starting' | 'listening' | 'stopping'; text: string };

const recognitionErrors: Record<string, string> = {
  'not-allowed': 'Allow access to the microphone in the browser settings.',
  'service-not-allowed': 'The browser blocked the speech recognition service.',
  'audio-capture': 'The browser couldn\'t get the sound from the microphone.',
  'no-speech': 'No speech was recognized. Try again.',
  network:
    'Speech recognition service is unavailable. Check the Internet connection.',
  'language-not-supported':
    'This browser does not support dictation in the selected language.',
};

const recognitionFailed = 'I couldn\'t recognize the speech. Try again.';

function release(recording: Recording, abort: boolean) {
  if (recording.stopTimeout !== null)
    window.clearTimeout(recording.stopTimeout);
  const { recognition } = recording;
  recognition.onstart =
    recognition.onresult =
    recognition.onerror =
    recognition.onend =
      null;
  if (abort) recognition.abort();
}

export function useBrowserDictation(
  onComplete: (text: string, send: boolean) => void,
) {
  const { t, locale } = useLanguage();
  const [capture, setCapture] = useState<Capture | null>(null);
  const [error, setError] = useState('');
  const active = useRef<Recording | null>(null);
  const complete = useRef(onComplete);

  useLayoutEffect(() => {
    complete.current = onComplete;
  }, [onComplete]);

  useLayoutEffect(
    () => () => {
      const recording = active.current;
      active.current = null;
      if (recording) release(recording, true);
    },
    [],
  );

  function finish(recording: Recording, failure = '') {
    if (active.current !== recording) return;
    active.current = null;
    release(recording, !!failure);
    setCapture(null);
    const text = [recording.finalText, recording.interimText]
      .filter(Boolean)
      .join(' ');
    const incomplete = !!recording.interimText;
    setError(
      failure ||
        (incomplete
          ? t('Part of the dictation remains unconfirmed. Check the text before sending.')
          : text
            ? ''
            : recognitionErrors['no-speech']),
    );
    if (text) complete.current(text, recording.send && !failure && !incomplete);
  }

  function start() {
    if (active.current) return;
    if (!window.isSecureContext) {
      setError(
        t('To dictate, open MayPlane on HTTPS or at your local address.'),
      );
      return;
    }
    const { SpeechRecognition, webkitSpeechRecognition } =
      window as RecognitionWindow;
    const Recognition = SpeechRecognition ?? webkitSpeechRecognition;
    if (!Recognition) {
      setError(
        t('This browser doesn\'t support dictation. You can use the microphone on the keyboard.'),
      );
      return;
    }
    const recognition = new Recognition();
    const recording: Recording = {
      recognition,
      finalText: '',
      interimText: '',
      send: false,
      stopTimeout: null,
    };
    recognition.lang = locale === 'ru' ? 'ru-RU' : 'en-US';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () =>
      setCapture((current) =>
        current?.phase === 'starting'
          ? { ...current, phase: 'listening' }
          : current,
      );
    recognition.onresult = ({ results }) => {
      const final: string[] = [];
      const interim: string[] = [];
      // Each result event includes the cumulative final segments and the current interim segments.
      for (const result of Array.from(results)) {
        (result.isFinal ? final : interim).push(result[0].transcript.trim());
      }
      recording.finalText = final.filter(Boolean).join(' ');
      recording.interimText = interim.filter(Boolean).join(' ');
      setCapture(
        (current) =>
          current && {
            ...current,
            text: [recording.finalText, recording.interimText]
              .filter(Boolean)
              .join(' '),
          },
      );
    };
    recognition.onerror = ({ error }) =>
      finish(recording, recognitionErrors[error] || recognitionFailed);
    recognition.onend = () => finish(recording);
    active.current = recording;
    setError('');
    setCapture({ phase: 'starting', text: '' });
    try {
      recognition.start();
    } catch (error) {
      finish(
        recording,
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? recognitionErrors['not-allowed']
          : recognitionFailed,
      );
    }
  }

  function stop(send = false) {
    const recording = active.current;
    if (!recording) return false;
    if (recording.stopTimeout !== null) return true;
    recording.send = send;
    setCapture((current) => current && { ...current, phase: 'stopping' });
    recording.stopTimeout = window.setTimeout(
      () =>
        finish(
          recording,
          t('The browser didn’t finish speech recognition. Check your draft or try again.'),
        ),
      8000,
    );
    try {
      recording.recognition.stop();
    } catch {
      finish(recording, recognitionFailed);
    }
    return true;
  }

  return { capture, error: t(error), start, stop, clearError: () => setError('') };
}
