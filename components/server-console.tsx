'use client';

import { useLanguage } from '@/components/language';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal as XTerminal } from '@xterm/xterm';
import {
  Terminal,
  RefreshCw,
  Unplug,
  Eraser,
  Copy,
  ClipboardPaste,
} from 'lucide-react';
import {
  terminalClipboardKey,
  terminalInputChunks,
} from '@/lib/terminal-input.mjs';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from './ui/dialog';
import type { Workspace } from '@/lib/use-workspace';
import type { Server } from '@/lib/domain';
export function ServerConsole({
  server,
  ws,
  onClose,
  initialCommand,
}: {
  server: Server | null;
  ws: Workspace;
  onClose: () => void;
  initialCommand?: string;
}) {
  const { t } = useLanguage();
  return (
    <Dialog
      open={!!server}
      onOpenChange={(open, details) => {
        if (
          !open &&
          details.reason === 'escape-key' &&
          details.event.target instanceof Element &&
          details.event.target.closest('.ssh-terminal')
        ) {
          details.cancel();
          return;
        }
        if (!open) onClose();
      }}
    >
      <DialogContent className="server-console-dialog">
        {server && (
          <>
            <DialogHeader>
              <DialogTitle>
                <Terminal size={20} />{' ' + t('Console ·') + ' '}{server.name}
              </DialogTitle>
              <DialogDescription>
                {server.transport === 'local'
                  ? t('Local session · {0}', server.username)
                  : t('{0}@{1}:{2} · Interactive SSH session', server.username, server.host, server.port)}
              </DialogDescription>
            </DialogHeader>
            <ConsoleSession
              key={server.id}
              serverId={server.id}
              ws={ws}
              initialCommand={initialCommand}
            />
            <p className="console-note">{t('Ctrl+C copies the selection, without highlighting, interrupts the command. Ctrl+V inserts text. Scrolling up shows the story.')}<br />{t('Commands run with the permissions of') + ' '}{server.username}{t('Closing the window ends the session. The panel does not record input and output; the command history can be stored by the server shell.')}</p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
export function ConsoleSession({
  serverId,
  ws,
  initialCommand,
  sessionId,
}: {
  serverId: string;
  ws: Workspace;
  initialCommand?: string;
  sessionId?: string;
}) {
  const { t } = useLanguage();
  const host = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const terminal = useRef<XTerminal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState('connecting');
  const [error, setError] = useState('');
  const { connection, terminalTicket } = ws;
  function sendKey(data: string) {
    if (socket.current?.readyState !== WebSocket.OPEN) return;
    socket.current.send(JSON.stringify({ type: 'input', data }));
    terminal.current?.focus();
  }
  const copySelection = useCallback(async () => {
    const text = terminal.current?.getSelection();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setError(
        'Failed to copy the selection. Allow access to the clipboard in the browser.',
      );
    }
  }, []);
  const pasteClipboard = useCallback(async () => {
    const target = terminal.current;
    if (!target || socket.current?.readyState !== WebSocket.OPEN) return;
    try {
      const text = await navigator.clipboard.readText();
      if (
        terminal.current !== target ||
        socket.current?.readyState !== WebSocket.OPEN
      )
        return;
      target.paste(text);
      target.focus();
    } catch {
      setError(
        'I couldn\'t read the clipboard. Allow the insertion in the browser or use its context menu.',
      );
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    let term: XTerminal | undefined;
    let observer: ResizeObserver | undefined;
    let client: WebSocket | undefined;
    let ready = false;
    let connectTimeout: ReturnType<typeof setTimeout> | undefined;
    async function start() {
      try {
        if (!connection)
          throw new Error('Connect the server part in the settings.');
        const [{ Terminal: Term }, { FitAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
        ]);
        if (cancelled || !host.current) return;
        term = new Term({
          cursorBlink: true,
          fontFamily: 'Consolas, "Liberation Mono", monospace',
          fontSize: 14,
          scrollback: 10000,
          scrollOnUserInput: true,
          theme: {
            background: '#121b22',
            foreground: '#e2ece7',
            cursor: '#79d4b3',
            selectionBackground: '#34524a',
          },
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(host.current);
        terminal.current = term;
        term.attachCustomKeyEventHandler((event) =>
          terminalClipboardKey(event, {
            hasSelection: () => !!term?.hasSelection(),
            copy: () => {
              void copySelection();
            },
            paste: () => {
              if (ready) void pasteClipboard();
            },
            interrupt: () => {
              if (ready)
                client?.send(JSON.stringify({ type: 'input', data: '\u0003' }));
            },
          }),
        );
        fit.fit();
        const ticket = await terminalTicket(serverId, sessionId);
        if (cancelled) return;
        const url = new URL(
          (connection.url || window.location.origin) +
            `/api/servers/${serverId}/terminal`,
        );
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        client = new WebSocket(url, ['mayplane-terminal', ticket.ticket]);
        socket.current = client;
        client.binaryType = 'arraybuffer';
        connectTimeout = setTimeout(() => {
          if (cancelled || ready) return;
          setError(
            'The server didn\'t respond. Check the connection and try again.',
          );
          setState('error');
          client?.close();
        }, 25000);
        const resize = (initial = false) => {
          if (cancelled) return;
          if (host.current?.offsetWidth && host.current.offsetHeight) fit.fit();
          else if (!initial) return;
          if (client?.readyState === WebSocket.OPEN)
            client.send(
              JSON.stringify({
                type: 'resize',
                cols: Math.max(2, Math.min(500, term!.cols)),
                rows: Math.max(2, Math.min(200, term!.rows)),
              }),
            );
        };
        observer = new ResizeObserver(() => resize());
        observer.observe(host.current);
        term.onData((data) => {
          if (ready && client?.readyState === WebSocket.OPEN) {
            for (const chunk of terminalInputChunks(data))
              client.send(
                JSON.stringify({
                  type: 'input',
                  data: chunk,
                }),
              );
          }
        });
        client.onopen = () => {
          if (!cancelled) {
            setState('connecting');
            setError('');
          }
        };
        client.onmessage = (event) => {
          if (cancelled) return;
          if (event.data instanceof ArrayBuffer) {
            term?.write(new Uint8Array(event.data));
            return;
          }
          const message = JSON.parse(event.data);
          if (message.type === 'connected') resize(true);
          if (message.type === 'ready') {
            ready = true;
            clearTimeout(connectTimeout);
            setState('ready');
            if (host.current?.offsetWidth && (!sessionId || !matchMedia('(pointer: coarse)').matches))
              term?.focus();
            if (initialCommand)
              client?.send(
                JSON.stringify({ type: 'input', data: initialCommand + '\r' }),
              );
          }
          if (message.type === 'error') {
            ready = false;
            setError(message.message);
            setState('error');
          }
          if (message.type === 'exit') {
            ready = false;
            setState((previous) =>
              previous === 'error' ? previous : 'closed',
            );
          }
        };
        client.onerror = () => {
          if (!cancelled) {
            setError(
              'Connection to the console is interrupted.',
            );
            setState('error');
          }
        };
        client.onclose = (event) => {
          ready = false;
          clearTimeout(connectTimeout);
          if (!cancelled && event.code === 1006) {
            setError('Communication to the console is lost. Press "Connect."');
            setState('error');
            return;
          }
          if (!cancelled && event.reason)
            setError((message) => message || event.reason);
          if (!cancelled)
            setState((previous) =>
              previous === 'error' ? previous : 'closed',
            );
        };
      } catch (e) {
        if (!cancelled) {
          setError((e as Error).message);
          setState('error');
        }
      }
    }
    void start();
    return () => {
      cancelled = true;
      ready = false;
      clearTimeout(connectTimeout);
      observer?.disconnect();
      if (client) {
        client.onmessage = null;
        client.onerror = null;
        client.onclose = null;
        client.close();
      }
      term?.dispose();
      terminal.current = null;
      socket.current = null;
    };
  }, [serverId, connection, terminalTicket, attempt, initialCommand, sessionId, copySelection, pasteClipboard]);
  return (
    <>
      <div className="console-toolbar">
        <output className={state === 'ready' ? 'console-online' : ''}>
          {
            (
              {
                connecting: t('Connecting…'),
                ready: t('Connection open'),
                closed: t('Session over'),
                error: t('Connection error'),
              } as Record<string, string>
            )[state]
          }
        </output>
        <div>
          <Button
            variant="outline"
            disabled={state !== 'ready'}
            aria-label={t('Copy selection')}
            title={t('Ctrl+C — Copy selection')}
            onClick={() => void copySelection()}
          >
            <Copy size={15} />
          </Button>
          <Button
            variant="outline"
            disabled={state !== 'ready'}
            aria-label={t('Paste from clipboard')}
            title={t('Ctrl+V — Paste')}
            onClick={() => void pasteClipboard()}
          >
            <ClipboardPaste size={15} />
          </Button>
          <Button
            variant="outline"
            disabled={state !== 'ready'}
            aria-label={t('Interrupt command (Ctrl+C)')}
            onClick={() => sendKey('\u0003')}
          >
            {sessionId ? 'Ctrl+C' : t('Interrupt · Ctrl+C')}
          </Button>
          <Button
            variant="outline"
            aria-label={t('Clear the screen')}
            onClick={() => terminal.current?.clear()}
          >
            <Eraser size={15} />
          </Button>
          {state === 'ready' || state === 'connecting' ? (
            <Button
              variant="outline"
              disabled={state === 'connecting'}
              aria-label={t('Disconnect console')}
              title={t('Disconnect console')}
              onClick={() => {
                socket.current?.close();
                setState('closed');
              }}
            >
              <Unplug size={15} />
              {!sessionId && t('Disconnect')}
            </Button>
          ) : (
            <Button
              variant="outline"
              onClick={() => {
                setState('connecting');
                setError('');
                setAttempt((a) => a + 1);
              }}
            >
              <RefreshCw size={15} />{t('Connect')}</Button>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="form-error">
          {t(error)}
        </p>
      )}
      <div className="ssh-terminal">
        <div className="ssh-terminal-host" ref={host} />
      </div>
      {sessionId && (
        <fieldset className="chat-console-keys">
          <legend className="sr-only">{t('Console keys')}</legend>
          {[
            ['Tab', '\t', t('Tab · Autocomplement')],
            ['↑', '\u001b[A', t('Previous team')],
            ['↓', '\u001b[B', t('Next team')],
            ['Esc', '\u001b', 'Escape'],
          ].map(([label, data, description]) => (
            <Button
              key={label}
              variant="outline"
              aria-label={description}
              disabled={state !== 'ready'}
              onClick={() => sendKey(data)}
            >
              {label}
            </Button>
          ))}
        </fieldset>
      )}
    </>
  );
}
