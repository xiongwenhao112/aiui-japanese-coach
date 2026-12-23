<script def>
{
  "navigationBarTitleText": "日语学习助手",
  "description": "拍照识别清楚可见的主要物体，词卡数量不设固定上限，横向选择并听日语发音。"
}
</script>

<script setup>
import wx from 'wx';
import { createPage } from '../../modules/page.js';
import { createBundledDictionary } from '../../modules/dictionary-assets.js';
import speechAssets from '../../modules/speech-assets.js';
const page = createPage(undefined, wx, undefined, speechAssets, createBundledDictionary());
export default {
  ...page,
  onKeyUp(e) { return page.onKeyUp.call(this, e); }
};
</script>

<page>
  <view class="shell">
    <view class="header">
      <view class="brand"><text class="brand-name">目で学ぶ</text></view>
      <text class="build-version">{{appVersion ? 'v' + appVersion : ''}}</text>
    </view>

    <view ink:if="{{screen === 'capture' && capturePhase === 'ready'}}" class="content home-content">
      <view class="home-hero">
        <text class="home-title">拍照学日语</text>
        <text class="home-sub">对准物品拍一张，学会它的日语说法</text>
      </view>
      <view class="home-features">
        <text class="feature-line">· 认出物品，给出日语词形、假名和罗马音</text>
        <text class="feature-line">· 每个词都有中文释义，常用词配真人录音</text>
        <text class="feature-line">· 左右滑动切换词卡，轻触卡片听发音</text>
      </view>
      <view class="home-actions">
        <button class="home-action {{homeIndex === 0 ? 'selected' : ''}}" bindtap="homeStart"><text class="button-label">开始使用</text></button>
        <button class="home-action {{homeIndex === 1 ? 'selected' : ''}}" bindtap="homeSources"><text class="button-label">词典来源</text></button>
      </view>
    </view>

    <view ink:if="{{screen === 'capture' && capturePhase === 'camera'}}" class="content capture-content">
      <view class="viewfinder">
        <text class="finder-word">对准物品</text>
        <text class="capture-description">把物品放在取景框中央</text>
      </view>
      <button class="capture-button selected" bindtap="shootPhoto"><text class="button-label">开始拍照</text></button>
    </view>

    <view ink:if="{{screen === 'capture' && capturePhase !== 'ready' && capturePhase !== 'camera'}}" class="content loading-content" bindtap="captureTap">
      <view class="loading-symbol">
        <view class="loading-scan">
          <view class="scan-corner-h" style="transform: translateX(-31px) translateY(-27px);"></view>
          <view class="scan-corner-h" style="transform: translateX(31px) translateY(-27px);"></view>
          <view class="scan-corner-h" style="transform: translateX(-31px) translateY(27px);"></view>
          <view class="scan-corner-h" style="transform: translateX(31px) translateY(27px);"></view>
          <view class="scan-corner-v" style="transform: translateX(-37px) translateY(-21px);"></view>
          <view class="scan-corner-v" style="transform: translateX(37px) translateY(-21px);"></view>
          <view class="scan-corner-v" style="transform: translateX(-37px) translateY(21px);"></view>
          <view class="scan-corner-v" style="transform: translateX(37px) translateY(21px);"></view>
          <view class="scan-object"><view class="scan-object-circle"></view><view class="scan-object-base"></view></view>
          <view ink:if="{{capturePhase !== 'capturing'}}" class="scan-line" style="transform: translateY({{loadScanY}}px);"></view>
        </view>
      </view>
      <view class="loading-copy">
        <text class="loading-title">{{capturePhase === 'capturing' ? '正在拍照，请保持稳定' : capturePhase === 'preparing' ? '正在准备日语发音……' : cards.length > 0 || capturePhase === 'verifying' || capturePhase === 'repairing' ? (hasConfirmedWords ? '正在核对词条并准备发音……' : '正在核对日语词条……') : '正在识别照片中的物品……'}}</text>
        <text class="loading-hint">{{capturePhase === 'capturing' ? '照片拍好后再移动视线' : '拍照完成，可以自然移动'}}</text>
      </view>
      <view ink:if="{{capturePhase !== 'capturing'}}" class="loading-progress">
        <view class="progress-track">
          <view ink:if="{{cards.length > 0}}" class="progress-fill" style="width: {{loadPercent}}%;"></view>
        </view>
        <text class="loading-count">{{cards.length > 0 ? '已加载 ' + readyCount + '/' + cards.length : '已加载 —/—'}}</text>
      </view>
    </view>

    <view ink:if="{{screen === 'choose'}}" class="content choose-content">
      <view class="choose-head">
        <text class="choose-title">你拍的是哪个？</text>
        <text class="choose-sub">{{chooseTitle}}{{chooseTotal > 1 ? ' · ' + chooseStep + '/' + chooseTotal : ''}} · {{chooseLabel}}</text>
      </view>
      <view class="reel">
        <button class="side-card {{choosePrevious ? '' : 'empty-side'}}" bindtap="previousChoice"><view class="side-direction"><view class="side-chevron chevron-left"></view></view><text class="side-label">{{choosePreviousLabel}}</text></button>
        <button class="study-card choose-card" bindtap="confirmChoice" style="height: {{chooseViewportHeight + 12}}px;">
          <scroll-view class="choose-scroll" scroll-y="{{chooseExtended}}" scroll-top="{{chooseScroll}}" style="height: {{chooseViewportHeight}}px;">
            <view class="choose-body" style="height: {{chooseBodyHeight}}px;">
              <view class="choose-lines"><text ink:for="{{chooseLines.chinese}}" ink:key="id" class="choose-gloss-main">{{item.text}}</text></view>
              <view class="choose-lines"><text ink:for="{{chooseLines.word}}" ink:key="id" class="choose-word">{{item.text}}</text></view>
              <view class="choose-lines"><text ink:for="{{chooseLines.pos}}" ink:key="id" class="choose-gloss">{{item.text}}</text></view>
              <view ink:if="{{chooseFieldHint}}" class="choose-lines"><text ink:for="{{chooseLines.fields}}" ink:key="id" class="choose-gloss">{{item.text}}</text></view>
              <view ink:if="{{chooseShowEnglish}}" class="choose-lines"><text ink:for="{{chooseLines.english}}" ink:key="id" class="choose-english">{{item.text}}</text></view>
            </view>
          </scroll-view>
        </button>
        <button class="side-card {{chooseNext ? '' : 'empty-side'}}" bindtap="nextChoice"><view class="side-direction"><view class="side-chevron chevron-right"></view></view><text class="side-label">{{chooseNextLabel}}</text></button>
      </view>
    </view>

    <view ink:if="{{screen === 'cards'}}" class="content cards-content">
      <view class="section-row">
        <text class="section-status">{{audioPhase === 'preparing' ? '正在准备 · 点选取消' : audioPhase === 'playing' || audioPhase === 'starting' ? '正在播放 · 点选停止' : currentStatus}}</text>
        <text class="counter">{{indexLabel}}</text>
      </view>
      <view class="reel">
        <button class="side-card {{previous ? '' : 'empty-side'}}" bindtap="previousCard"><view class="side-direction"><view class="side-chevron chevron-left"></view></view><text class="side-label">{{previous ? previousLabel : '起点'}}</text></button>
        <button class="study-card {{compactCard ? 'compact-card' : ''}}" bindtap="playSelected">
          <scroll-view class="study-scroll" scroll-y="{{extendedCard}}" scroll-top="{{cardScroll}}" style="height: {{cardViewportHeight}}px;">
          <view class="study-body" style="height: {{cardBodyHeight}}px;">
          <view class="japanese-lines"><text ink:for="{{currentLines.japanese}}" ink:key="id" class="japanese">{{item.text}}</text></view>
          <view class="lesson-field"><text class="field-label">平假名</text><view class="field-lines"><text ink:for="{{currentLines.reading}}" ink:key="id" class="field-value kana-value">{{item.text}}</text></view></view>
          <view class="lesson-field"><text class="field-label">罗马音</text><view class="field-lines"><text ink:for="{{currentLines.romaji}}" ink:key="id" class="field-value romaji-value">{{item.text}}</text></view></view>
          <view class="lesson-field"><text class="field-label">词性</text><view class="field-lines"><text ink:for="{{currentLines.pos}}" ink:key="id" class="field-value">{{item.text}}</text></view></view>
          <view class="lesson-field"><text class="field-label">中文</text><view class="field-lines"><text ink:for="{{currentLines.chinese}}" ink:key="id" class="field-value">{{item.text}}</text></view></view>
          </view>
          </scroll-view>
        </button>
        <button class="side-card {{next ? '' : 'empty-side'}}" bindtap="nextCard"><view class="side-direction"><view class="side-chevron chevron-right"></view></view><text class="side-label">{{next ? nextLabel : '终点'}}</text></button>
      </view>
      <view class="actions-row">
        <view class="dots"><button ink:for="{{dots}}" ink:key="id" data-index="{{item.index}}" class="dot {{item.selected ? 'dot-selected' : ''}}" bindtap="selectCard"><view ink:if="{{item.practiced}}" class="dot-check {{item.selected ? 'dot-check-selected' : ''}}"></view><text ink:else class="dot-number {{item.selected ? 'dot-number-selected' : ''}}">{{item.index + 1}}</text></button></view>
      </view>
    </view>

    <view ink:if="{{confirmBack}}" class="confirm-mask" bindtap="dismissBackConfirm">
      <view class="confirm-card">
        <text class="confirm-title">要返回首页吗？</text>
        <text class="confirm-sub">返回首页后，可重新拍照学习</text>
        <view class="confirm-actions">
          <button class="confirm-action {{confirmIndex === 0 ? 'selected' : ''}}" catchtap="dismissBackConfirm"><text class="button-label">取消</text></button>
          <button class="confirm-action {{confirmIndex === 1 ? 'selected' : ''}}" catchtap="acceptBackConfirm"><text class="button-label">返回</text></button>
        </view>
        <text class="confirm-hint">左右选择 · 轻触确认 · 双击取消</text>
      </view>
    </view>

    <view ink:if="{{screen === 'sources'}}" class="content sources-content">
      <view class="source-copy">
        <text class="source-title">词典与数据来源</text>
        <text class="source-name">EDRDG · JMdict 日英词典</text>
        <text class="source-line">{{dictionaryEdition}} · {{dictionaryEntryCount}} 个词条</text>
        <text class="source-line">© James William Breen 与 EDRDG · CC BY-SA 4.0</text>
        <text class="source-link">www.edrdg.org/edrdg/licence.html</text>
        <view class="source-divider"></view>
        <text class="source-name">真人发音：Tofugu 音频库</text>
        <text class="source-line">WaniKani 母语者录音 · CC BY-SA 4.0</text>
        <text class="source-link">github.com/tofugu/japanese-vocabulary-pronunciation-audio</text>
        <text class="source-note">常用词用真人录音，其余由合成音补齐。</text>
      </view>
      <view class="source-actions">
        <button class="return-button {{sourceAction === 'back' ? 'source-selected' : ''}}" bindtap="back"><text class="button-label">返回学习</text></button>
      </view>
    </view>

    <view class="status-bar {{noticeError ? 'status-error' : ''}}"><text class="status-text">{{noticeError ? notice : screen === 'capture' && capturePhase === 'camera' ? notice || '轻触开始拍照 · 双击返回首页' : screen === 'capture' && capturePhase !== 'ready' ? '双击取消拍照' : screen === 'cards' && current.loadState === 'failed' && audioPhase === 'idle' ? currentNote || '这个词尚未加载完成，轻触重试' : screen === 'cards' && extendedCard ? '上下查看长词 · 左右切词 · 轻触听音' : notice || (screen === 'capture' ? '左右滑动选择 · 轻触确认' : screen === 'choose' ? '左右切换 · 轻触确认 · 双击返回' : screen === 'sources' ? '上下选择 · 轻触确认 · 双击返回' : '左右滑动切词 · 轻触听音 · 双击返回')}}</text></view>
  </view>
</page>

<style>
.shell {
  --ink: #40ff5e;
  --text: rgba(64, 255, 94, 0.88);
  --muted: rgba(64, 255, 94, 0.72);
  --line: rgba(64, 255, 94, 0.24);
  --line-default: rgba(64, 255, 94, 0.48);
  --active: rgba(64, 255, 94, 0.06);
  width: 100%; height: 100%; box-sizing: border-box; padding: 12px 16px;
  display: flex; flex-direction: column; gap: 8px;
  color: var(--text); background-color: #000000; font-family: sans-serif;
}
.header { width: 100%; height: 32px; flex-shrink: 0; display: flex; flex-direction: row; align-items: center; justify-content: space-between; }
.home-content { justify-content: center; gap: 14px; }
.home-hero { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.home-title { font-size: 30px; line-height: 38px; font-weight: 500; text-align: center; color: var(--ink); }
.home-sub { font-size: 12px; line-height: 18px; text-align: center; color: var(--muted); }
.home-features { width: 100%; display: flex; flex-direction: column; gap: 4px; }
.feature-line { width: 100%; font-size: 11px; line-height: 17px; color: var(--text); }
.home-actions { width: 100%; display: flex; flex-direction: row; gap: 10px; }
.home-action { flex-grow: 1; flex-basis: 0; height: 40px; box-sizing: border-box; padding: 0; border: 1px solid var(--line-default); border-radius: 6px; display: flex; align-items: center; justify-content: center; }
.brand { display: flex; flex-direction: row; align-items: center; gap: 10px; }
.brand-name { font-size: 17px; line-height: 24px; font-weight: 500; color: var(--ink); }
.build-version { font-size: 9px; line-height: 14px; color: var(--muted); }
.shell { position: relative; }
.confirm-mask { position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: #000000; display: flex; align-items: center; justify-content: center; padding: 28px 24px; box-sizing: border-box; }
.confirm-card { width: 100%; display: flex; flex-direction: column; gap: 12px; }
.confirm-title { width: 100%; font-size: 20px; line-height: 28px; text-align: center; color: var(--ink); }
.confirm-sub { width: 100%; font-size: 11px; line-height: 16px; text-align: center; color: var(--muted); }
.confirm-actions { width: 100%; display: flex; flex-direction: row; gap: 10px; }
.confirm-action { flex-grow: 1; flex-basis: 0; height: 44px; box-sizing: border-box; padding: 0; border: 1px solid var(--line-default); border-radius: 6px; display: flex; align-items: center; justify-content: center; }
.confirm-hint { width: 100%; font-size: 10px; line-height: 14px; text-align: center; color: var(--muted); }
.button-label { font-size: 12px; line-height: 18px; text-align: center; color: var(--text); }
.selected { border-color: var(--ink); background-color: var(--active); color: var(--ink); }
.content { width: 100%; flex-grow: 1; flex-shrink: 1; flex-basis: 0; display: flex; flex-direction: column; }
.capture-content { align-items: center; justify-content: center; gap: 12px; }
.viewfinder { width: 100%; height: 136px; flex-shrink: 0; box-sizing: border-box; padding: 16px; border: 1px solid var(--line); border-radius: 6px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; }
.finder-word { font-size: 28px; line-height: 36px; font-weight: 500; color: var(--ink); text-align: center; }
.capture-description { font-size: 13px; line-height: 20px; color: var(--text); text-align: center; }
.capture-button { width: 100%; height: 36px; flex-shrink: 0; box-sizing: border-box; padding: 0; border: 1px solid var(--line-default); border-radius: 4px; background-color: var(--active); display: flex; align-items: center; justify-content: center; }
.capture-caption { font-size: 11px; line-height: 16px; color: var(--muted); text-align: center; }
.loading-content { align-items: center; justify-content: center; gap: 24px; }
.loading-symbol { width: 120px; height: 64px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
.loading-scan { width: 76px; height: 56px; display: flex; align-items: center; justify-content: center; }
.scan-corner-h { position: absolute; width: 12px; height: 1px; background-color: var(--ink); opacity: 0.6; }
.scan-corner-v { position: absolute; width: 1px; height: 12px; background-color: var(--ink); opacity: 0.6; }
.scan-object { position: absolute; width: 26px; height: 26px; display: flex; flex-direction: column; align-items: center; gap: 4px; opacity: 0.24; }
.scan-object-circle { width: 12px; height: 12px; border: 1px solid var(--ink); border-radius: 50%; }
.scan-object-base { width: 24px; height: 1px; background-color: var(--ink); }
.scan-line { position: absolute; width: 62px; height: 1px; background-color: var(--ink); opacity: 0.8; transition: transform 600ms linear; }
.loading-copy { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.loading-title { width: 100%; font-size: 19px; line-height: 28px; text-align: center; color: var(--text); }
.loading-hint { width: 100%; font-size: 12px; line-height: 18px; text-align: center; color: var(--muted); }
.loading-progress { width: 252px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
.progress-track { width: 100%; height: 3px; background-color: var(--line); border-radius: 2px; }
.progress-fill { height: 3px; background-color: var(--ink); border-radius: 2px; transition: width 320ms ease; }
.loading-count { width: 100%; font-size: 12px; line-height: 18px; font-family: monospace; text-align: center; color: var(--muted); }
.choose-content { justify-content: center; gap: 8px; }
.choose-head { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.choose-title { width: 100%; font-size: 22px; line-height: 30px; text-align: center; color: var(--ink); }
.choose-sub { width: 100%; font-size: 12px; line-height: 18px; text-align: center; color: var(--muted); }
.reel .choose-card { gap: 0; }
.choose-scroll { width: 304px; flex-shrink: 0; }
.choose-body { width: 304px; display: flex; flex-direction: column; gap: 4px; }
.choose-lines { width: 304px; flex-shrink: 0; display: flex; flex-direction: column; }
.choose-gloss-main { width: 100%; font-size: 21px; line-height: 27px; text-align: center; color: var(--ink); }
.choose-word { width: 100%; font-size: 13px; line-height: 18px; text-align: center; color: var(--text); }
.choose-reading { width: 100%; font-size: 13px; line-height: 18px; text-align: center; color: var(--text); }
.choose-gloss { width: 100%; font-size: 11px; line-height: 16px; text-align: center; color: var(--muted); }
.choose-english { width: 100%; font-size: 11px; line-height: 16px; text-align: center; color: var(--muted); }
.cards-content { gap: 6px; }
.section-row { width: 100%; height: 18px; flex-shrink: 0; display: flex; flex-direction: row; align-items: center; justify-content: space-between; }
.section-status { flex-grow: 1; flex-shrink: 1; flex-basis: 0; font-size: 11px; line-height: 16px; color: var(--muted); }
.counter { width: 96px; flex-shrink: 0; font-family: monospace; font-size: 12px; line-height: 16px; text-align: right; color: var(--ink); }
.reel { width: 100%; flex-grow: 1; flex-shrink: 1; flex-basis: 0; display: flex; flex-direction: row; align-items: center; gap: 8px; }
.choose-content .reel { flex-grow: 0; justify-content: center; }
.side-card { width: 40px; height: 72px; flex-shrink: 0; box-sizing: border-box; padding: 2px; border: 1px solid var(--line); border-radius: 4px; background-color: #000000; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }
.side-direction { width: 24px; height: 24px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
.side-chevron { width: 12px; height: 12px; box-sizing: border-box; border: 2px solid var(--text); border-width: 0 0 2px 2px; }
.chevron-left { transform: rotate(45deg); }
.chevron-right { transform: rotate(225deg); }
.side-label { width: 30px; font-size: 10px; line-height: 14px; text-align: center; color: var(--muted); }
.empty-side { border-style: dashed; opacity: 0.65; }
.study-card { height: 100%; flex-grow: 1; flex-shrink: 1; flex-basis: 0; box-sizing: border-box; padding: 6px 10px; border: 1px solid var(--line-default); border-radius: 6px; background-color: var(--active); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }
.study-scroll { width: 304px; flex-shrink: 0; }
.study-body { width: 304px; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.japanese-lines { width: 304px; display: flex; flex-direction: column; }
.japanese { width: 304px; font-size: 26px; line-height: 32px; font-weight: 500; text-align: center; color: var(--ink); }
.lesson-field { width: 304px; display: flex; flex-direction: row; align-items: flex-start; gap: 6px; }
.field-label { width: 48px; flex-shrink: 0; font-size: 11px; line-height: 18px; color: var(--muted); }
.field-lines { width: 250px; flex-shrink: 0; display: flex; flex-direction: column; }
.field-value { width: 250px; font-size: 12px; line-height: 18px; color: var(--text); }
.romaji-value { font-family: monospace; }
.kana-value { font-size: 14px; line-height: 20px; }
.compact-card { gap: 2px; }
.compact-card .study-body { gap: 2px; }
.compact-card .japanese { font-size: 18px; line-height: 20px; }
.compact-card .field-label { font-size: 10px; line-height: 14px; }
.compact-card .field-value { font-size: 11px; line-height: 14px; }
.compact-card .kana-value { font-size: 12px; line-height: 16px; }
.actions-row { width: 100%; height: 30px; flex-shrink: 0; display: flex; flex-direction: row; align-items: center; justify-content: space-between; }
.dots { display: flex; flex-direction: row; align-items: center; gap: 5px; }
.dot { width: 36px; height: 26px; flex-shrink: 0; box-sizing: border-box; padding: 0; border: 1px solid var(--line); border-radius: 4px; background-color: #000000; display: flex; align-items: center; justify-content: center; }
.dot-selected { border-color: var(--ink); background-color: var(--ink); }
.dot-number { width: 28px; font-size: 11px; line-height: 16px; text-align: center; color: var(--text); }
.dot-number-selected { color: #000000; }
.dot-check { width: 6px; height: 11px; box-sizing: border-box; border: 2px solid var(--text); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dot-check-selected { border-color: #000000; }
.source-actions { width: 100%; display: flex; flex-direction: row; gap: 8px; }
.source-actions .return-button { flex-grow: 1; flex-basis: 0; }
.sources-content { justify-content: center; align-items: center; gap: 8px; }
.source-copy { width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.source-divider { width: 100%; height: 1px; margin: 2px 0; background-color: var(--line); }
.source-title { width: 100%; font-size: 18px; line-height: 24px; font-weight: 500; color: var(--ink); }
.source-name { width: 100%; font-size: 13px; line-height: 18px; color: var(--text); }
.source-line { width: 100%; font-size: 11px; line-height: 16px; color: var(--text); }
.source-link { width: 100%; font-size: 10px; line-height: 14px; color: var(--muted); }
.source-note { width: 100%; font-size: 10px; line-height: 14px; color: var(--muted); }
.return-button { width: 100%; height: 32px; flex-shrink: 0; box-sizing: border-box; padding: 0; border: 1px solid var(--line-default); border-radius: 4px; display: flex; align-items: center; justify-content: center; }
.source-selected { border-color: var(--ink); background-color: var(--active); }
.status-bar { width: 100%; height: 36px; flex-shrink: 0; box-sizing: border-box; padding: 3px 4px; display: flex; align-items: center; justify-content: center; }
.status-text { width: 424px; font-size: 11px; line-height: 14px; color: var(--muted); text-align: center; }
.status-error { border: 1px dashed var(--line-default); border-radius: 4px; }
.status-error .status-text { color: var(--ink); }
</style>
