<script def>
{
  "navigationBarTitleText": "日语学习助手",
  "description": "拍照识别最多五种主要物体，横向选择日语词卡并直接听发音。"
}
</script>

<script setup>
import page from '../../modules/page.js';
export default {
  ...page,
  onKeyUp(e) { return page.onKeyUp.call(this, e); }
};
</script>

<page>
  <view class="shell">
    <view class="header">
      <view class="brand"><text class="brand-mark">日</text><text class="brand-name">目で学ぶ</text><text class="brand-sub">日语学习助手</text></view>
      <text class="tag">实景学习</text>
    </view>

    <view ink:if="{{screen === 'capture'}}" class="content capture-content">
      <text class="eyebrow">从眼前的世界，学一句日语</text>
      <view class="viewfinder">
        <view class="finder-line"></view>
        <text class="finder-word">{{capturePhase === 'capturing' ? '正在拍照' : capturePhase === 'recognizing' ? '正在认识眼前的物体' : '看见，就会说'}}</text>
        <text class="secondary">{{capturePhase === 'ready' ? '对准清晰的主要物体' : '请稍等，完成后会自动展开学习卡片'}}</text>
        <view class="finder-line"></view>
      </view>
      <view class="action-row">
        <button class="button primary selected" bindtap="capture">{{capturePhase === 'ready' ? '拍一张 · 开始学习' : '处理中…'}}</button>
      </view>
      <text class="caption">一次最多 5 个词 · 轻触卡片听发音</text>
    </view>

    <view ink:if="{{screen === 'cards'}}" class="content cards-content">
      <view class="section-row"><text class="secondary">这次，认识眼前的这些物品</text><text class="counter">{{indexLabel}}</text></view>
      <view class="reel">
        <button class="side-card {{previous ? '' : 'empty-side'}}" bindtap="previousCard">
          <text class="side-direction">‹</text>
          <text class="side-word">{{previous ? previousLabel : '起点'}}</text>
          <text class="caption">{{previous ? previous.chinese : ''}}</text>
        </button>
        <button class="study-card" bindtap="playSelected">
          <text class="card-meta">{{current.practiced ? '✓ 已听过 · 点选再听' : '点选 · 听发音'}}</text>
          <text class="japanese {{wordSize}}">{{current.japanese}}</text>
          <text class="reading">{{current.reading}}</text>
          <text class="meaning">{{current.chinese}}</text>
          <text class="caption">{{current.romaji}}</text>
        </button>
        <button class="side-card {{next ? '' : 'empty-side'}}" bindtap="nextCard">
          <text class="side-direction">›</text>
          <text class="side-word">{{next ? nextLabel : '终点'}}</text>
          <text class="caption">{{next ? next.chinese : ''}}</text>
        </button>
      </view>
      <view class="dots-row">
        <view class="dots">
          <button ink:for="{{dots}}" ink:key="id" data-index="{{item.index}}" class="dot {{item.selected ? 'dot-selected' : ''}}" bindtap="selectCard"><text>{{item.practiced ? '✓' : item.index + 1}}</text></button>
        </view>
        <button class="text-button" bindtap="retake">重新拍照</button>
      </view>
    </view>

    <view class="notice {{noticeError ? 'notice-error' : ''}}"><text>{{notice || (screen === 'capture' ? '对准物体，轻触拍照。' : '左右切换，选一张听发音。')}}</text></view>
    <view class="footer"><text class="caption">{{screen === 'capture' ? '轻触拍照' : '滑动切换 · 轻触听音 · 双击返回'}}</text></view>
  </view>
</page>

<style>
.shell {
  --ink: #40ff5e;
  --text: rgba(64, 255, 94, 0.88);
  --muted: rgba(64, 255, 94, 0.48);
  --line: rgba(64, 255, 94, 0.24);
  --line-default: rgba(64, 255, 94, 0.48);
  --line-strong: rgba(64, 255, 94, 0.72);
  --active: rgba(64, 255, 94, 0.12);
  width: 100%; height: 100%; box-sizing: border-box; padding: 12px 16px;
  display: flex; flex-direction: column; justify-content: space-between;
  color: var(--text); background-color: #000000; font-family: sans-serif;
}

.header { display: flex; flex-direction: row; align-items: center; justify-content: space-between; height: 28px; flex-shrink: 0; }
.brand { display: flex; flex-direction: row; align-items: center; gap: 8px; }
.brand-mark { border: 1px solid var(--line-default); padding: 2px 5px; font-size: 13px; color: var(--ink); }
.brand-name { font-size: 16px; font-weight: 500; color: var(--ink); }
.brand-sub { font-size: 11px; color: var(--muted); }
.tag { font-size: 11px; border: 1px solid var(--line); border-radius: 4px; padding: 3px 6px; color: var(--muted); }

.content { width: 100%; display: flex; flex-direction: column; justify-content: space-between; flex: 1 1 auto; min-height: 0; }

.capture-content { align-items: center; justify-content: center; gap: 10px; }
.eyebrow { font-size: 13px; color: var(--muted); }
.viewfinder { width: 86%; border: 1px solid var(--line); border-radius: 6px; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 10px; padding: 18px 12px; }
.finder-line { width: 24px; height: 1px; background-color: var(--line); }
.finder-word { font-size: 22px; font-weight: 500; color: var(--ink); }
.secondary { font-size: 12px; line-height: 17px; color: var(--muted); }
.caption { font-size: 11px; line-height: 15px; color: var(--muted); }
.action-row { display: flex; flex-direction: row; gap: 8px; width: 86%; }
.button { height: 34px; box-sizing: border-box; padding: 5px 10px; border: 1px solid var(--line-default); border-radius: 4px; color: var(--text); background-color: #000000; font-size: 12px; line-height: 18px; display: flex; align-items: center; justify-content: center; }
.primary { flex-grow: 1; }
.selected { border: 1px solid var(--ink); background-color: var(--active); color: var(--ink); }

.cards-content { gap: 8px; }
.section-row { display: flex; flex-direction: row; align-items: center; justify-content: space-between; width: 100%; flex-shrink: 0; }
.counter { font-family: monospace; font-size: 13px; font-weight: 500; color: var(--ink); }

.reel { width: 100%; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: row; align-items: center; justify-content: center; gap: 8px; }

.side-card { width: 60px; box-sizing: border-box; padding: 6px 4px; border: 1px solid var(--line); border-radius: 6px; background-color: #000000; color: var(--muted); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; flex-shrink: 0; }
.side-direction { font-size: 20px; color: var(--text); }
.side-word { width: 100%; font-size: 13px; text-align: center; overflow: hidden; }
.empty-side { border-style: dashed; border-color: var(--line); opacity: 0.65; }

.study-card { flex: 1 1 auto; min-width: 0; box-sizing: border-box; padding: 12px 10px; border: 1px solid var(--line-strong); border-radius: 6px; background-color: var(--active); color: var(--ink); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; }
.card-meta { font-size: 10px; color: var(--muted); }
.japanese { font-weight: 500; line-height: 38px; text-align: center; color: var(--ink); }
.normal { font-size: 28px; }
.small { font-size: 20px; }
.reading { font-size: 14px; line-height: 18px; color: var(--text); text-align: center; }
.meaning { font-size: 13px; color: var(--text); }

.dots-row { display: flex; flex-direction: row; align-items: center; justify-content: space-between; width: 100%; flex-shrink: 0; }
.dots { display: flex; flex-direction: row; justify-content: center; align-items: center; gap: 6px; }
.dot { width: 22px; height: 22px; border: 1px solid var(--line); border-radius: 4px; padding: 0; background-color: #000000; color: var(--muted); font-size: 10px; display: flex; align-items: center; justify-content: center; }
.dot-selected { border-color: var(--ink); color: var(--ink); background-color: var(--active); }
.text-button { border: 0; background-color: #000000; padding: 1px 0; color: var(--text); font-size: 11px; }

.notice { height: 28px; display: flex; align-items: center; justify-content: center; padding: 2px 4px; box-sizing: border-box; color: var(--muted); font-size: 11px; line-height: 15px; text-align: center; flex-shrink: 0; }
.notice-error { border: 1px dashed var(--line-strong); border-radius: 4px; color: var(--ink); }
.footer { height: 24px; display: flex; flex-direction: row; align-items: center; justify-content: center; border-width: 1px 0 0 0; border-style: solid; border-color: var(--line); flex-shrink: 0; }
</style>
