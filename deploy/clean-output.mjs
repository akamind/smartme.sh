#!/usr/bin/env node
// Filtro da saída de processos não confiáveis (a suíte isolada, check-worker-cli) antes do terminal
// de quem instala: decodifica UTF-8 (byte inválido vira U+FFFD, acentos passam) e tira controles C0
// (menos TAB e LF), CR, DEL, controles C1 (U+0080 a U+009F, como o CSI de 8 bits) e as marcas de
// direção bidi (U+202A a U+202E, U+2066 a U+2069). Lê a entrada padrão e escreve na saída padrão.
import { stdin, stdout } from 'node:process';

// Intervalos montados por código para não pôr caracteres de controle literais na expressão.
const range = (from, to) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`;
const unsafe = new RegExp(
  `[${range(0x00, 0x08)}${range(0x0b, 0x1f)}${range(0x7f, 0x9f)}${range(0x202a, 0x202e)}${range(0x2066, 0x2069)}]`,
  'g',
);
export const clean = text => text.replace(unsafe, '');

if (import.meta.main) {
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of stdin) stdout.write(clean(decoder.decode(chunk, { stream: true })));
  stdout.write(clean(decoder.decode()));
}
