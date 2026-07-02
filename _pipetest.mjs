import { createSpeechQueue } from './src/audio/speechQueue.js';
import { createSentenceSplitter } from './src/agent/sentenceSplitter.js';
import { synthesizeStreaming } from './src/audio/tts.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { EventEmitter } from 'node:events';

process.env.TTS_BASE_URL='http://127.0.0.1:8004/v1'; process.env.TTS_VOICE='Olivia.wav';

const played=[];
const player = new EventEmitter();
player.play = () => { played.push(Math.round(performance.now()-t0)); setTimeout(()=>player.emit('idle'), 200); };
player.stop = () => {};
const connection = { subscribe: () => ({ unsubscribe(){} }) };

const t0 = performance.now();
const abort = new AbortController();
let firstAudio = null;
const queue = createSpeechQueue({ connection, player, synthFn: synthesizeStreaming, textOnly:false, signal:abort.signal, onFirstAudio:()=>{ firstAudio = Math.round(performance.now()-t0); }, log:{warn:(o,m)=>console.error('warn',m,o)} });
const splitter = createSentenceSplitter({ onSentence: s => { console.log('  sentence@'+Math.round(performance.now()-t0)+'ms:', JSON.stringify(s)); queue.enqueue(s); } });

const res = query({ prompt:'Reply with exactly two short spoken sentences confirming you are online and ready. Do not use any tools.', options:{ model:'claude-haiku-4-5', includePartialMessages:true, thinking:{type:'disabled'}, effort:'low', settingSources:[], maxTurns:1 } });
let firstToken=null;
for await (const m of res){
  if(m.type==='stream_event' && m.event?.type==='content_block_delta' && m.event.delta?.type==='text_delta'){ if(firstToken===null) firstToken=Math.round(performance.now()-t0); splitter.push(m.event.delta.text); }
}
splitter.flush(); queue.end();
await queue.donePromise;
console.log('RESULT firstToken-ms:', firstToken, '| firstAudio-ms:', firstAudio, '| segments-played:', played.length, 'at', JSON.stringify(played), '| total-ms:', Math.round(performance.now()-t0));
