import monitor from '../assets/pronunciations/monitor.wav';
import screen from '../assets/pronunciations/screen.wav';
import desk from '../assets/pronunciations/desk.wav';
import wall from '../assets/pronunciations/wall.wav';
import book from '../assets/pronunciations/book.wav';
import keyboard from '../assets/speech/word-keyboard.wav';
import kanaLabel from '../assets/speech/label-kana.wav';
import romajiLabel from '../assets/speech/label-romaji.wav';
import hintLabel from '../assets/speech/label-hint.wav';
import missing from '../assets/speech/hint-missing.wav';
import monitorHint from '../assets/speech/hint-monitor.wav';
import screenHint from '../assets/speech/hint-screen.wav';
import deskHint from '../assets/speech/hint-desk.wav';
import wallHint from '../assets/speech/hint-wall.wav';
import bookHint from '../assets/speech/hint-book.wav';
import keyboardHint from '../assets/speech/hint-keyboard.wav';

// Language is part of the key: a Chinese hint must never replace Japanese.
export default {
  'Japanese:もにたー': monitor, 'Japanese:がめん': screen, 'Japanese:つくえ': desk,
  'Japanese:かべ': wall, 'Japanese:ほん': book, 'Japanese:きーぼーど': keyboard,
  'Chinese:平假名。': kanaLabel, 'Chinese:罗马音。': romajiLabel,
  'Chinese:近似中文读音。': hintLabel, 'Chinese:暂缺': missing,
  'Chinese:莫尼塔': monitorHint, 'Chinese:嘎咩恩': screenHint, 'Chinese:粗库诶': deskHint,
  'Chinese:卡呗': wallHint, 'Chinese:厚恩': bookHint, 'Chinese:基波多': keyboardHint,
};
