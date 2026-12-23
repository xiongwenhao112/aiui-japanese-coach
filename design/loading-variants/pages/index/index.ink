<script def>
{"navigationBarTitleText":"加载动画预览","description":"日语学习助手的加载动画设计对比；进度是预览数据。"}
</script>
<script setup>
export default {
  data: {
    variant: 'cards', tick: 0, loaded: 4, total: 8, percent: 50,
    paused: false, demo: false, unknown: false, scanY: -18,
    cardStates: [{id:0,opacity:0.85,y:-3},{id:1,opacity:0.32,y:0},{id:2,opacity:0.32,y:0}],
    orbit: [], pageScale: 1, pageOpacity: 0.7, lineIndex: 0,
  },
  onLoad() { this.paint(0); },
  onShow() { this.start(); },
  onHide() { this.stop(); },
  onUnload() { this.stop(); },
  start() {
    this.stop();
    if (this.data.paused) return;
    this._timer = setInterval(() => {
      const tick = this.data.tick + 1;
      this.paint(tick);
      if (this.data.demo && tick % 4 === 0) {
        const loaded = this.data.loaded >= 8 ? 0 : this.data.loaded + 1;
        this.setData({loaded, percent: loaded * 12.5});
      }
    }, 600);
  },
  stop() {
    if (this._timer != null) { clearInterval(this._timer); this._timer = null; }
  },
  paint(tick) {
    const phase = tick % 8;
    const active = Math.floor((tick % 9) / 3);
    const cardStates = [0,1,2].map(id => ({id, opacity: id === active ? 0.85 : 0.32, y: id === active ? -3 : 0}));
    const orbit = Array.from({length:8}, (_,id) => {
      const angle = id * Math.PI / 4 - Math.PI / 2;
      const distance = (phase - id + 8) % 8;
      return {id,x:Math.round(Math.cos(angle)*24),y:Math.round(Math.sin(angle)*24),opacity:distance===0?0.9:distance===1?0.55:0.2};
    });
    this.setData({tick, cardStates, orbit,
      scanY: [-18,-9,0,9,18,9,0,-9][phase],
      pageScale: [1,0.75,0.4,0,-0.4,-0.75,-1,0][phase],
      pageOpacity: phase === 7 ? 0.15 : 0.65,
      lineIndex: Math.floor(phase / 3),
    });
  },
  togglePause() {
    this.setData({paused:!this.data.paused});
    this.start();
  },
  onKeyUp(event) {
    const code = event.code;
    if (code === 'KeyP' || code === 'Enter' || code === 'Backspace') {
      event.preventDefault(); this.togglePause();
    } else if (code === 'KeyS' || code === 'KeyG') {
      event.preventDefault(); this.setData({paused:code === 'KeyS'}); this.start();
    } else if (code === 'KeyD') {
      event.preventDefault();
      this.setData({demo:true, unknown:false, paused:false, loaded:0, percent:0}); this.start();
    } else if (code === 'KeyR') {
      event.preventDefault();
      this.setData({demo:false, unknown:false, loaded:4, percent:50});
    } else if (code === 'KeyU') {
      event.preventDefault(); this.setData({demo:false, unknown:true});
    } else if (/^Digit[0-8]$/.test(code)) {
      event.preventDefault();
      const loaded = Number(code.slice(-1));
      this.setData({loaded, percent:loaded*12.5, unknown:false, demo:false});
    }
    console.log('LOADING_PREVIEW_STATE', JSON.stringify({variant:this.data.variant,paused:this.data.paused,loaded:this.data.loaded,unknown:this.data.unknown}));
  },
};
</script>
<page>
  <view class="shell" bindtap="togglePause">
    <view class="header"><text class="brand-name">目で学ぶ</text></view>
    <view class="content">
      <view class="symbol-stage">
        <view ink:if="{{variant === 'cards'}}" class="cards">
          <view ink:for="{{cardStates}}" ink:key="id" class="tile" style="opacity: {{item.opacity}}; transform: translateY({{item.y}}px);">
            <view class="tile-line"></view><view class="tile-line short-line"></view>
          </view>
        </view>
        <view ink:if="{{variant === 'scan'}}" class="overlay scan">
          <view class="corner-h" style="transform: translateX(-31px) translateY(-27px);"></view>
          <view class="corner-h" style="transform: translateX(31px) translateY(-27px);"></view>
          <view class="corner-h" style="transform: translateX(-31px) translateY(27px);"></view>
          <view class="corner-h" style="transform: translateX(31px) translateY(27px);"></view>
          <view class="corner-v" style="transform: translateX(-37px) translateY(-21px);"></view>
          <view class="corner-v" style="transform: translateX(37px) translateY(-21px);"></view>
          <view class="corner-v" style="transform: translateX(-37px) translateY(21px);"></view>
          <view class="corner-v" style="transform: translateX(37px) translateY(21px);"></view>
          <view class="object-mark"><view class="object-circle"></view><view class="object-base"></view></view>
          <view class="scan-line" style="transform: translateY({{scanY}}px);"></view>
        </view>
        <view ink:if="{{variant === 'orbit'}}" class="overlay orbit">
          <view class="orbit-guide"></view>
          <view ink:for="{{orbit}}" ink:key="id" class="orbit-dot" style="opacity: {{item.opacity}}; transform: translateX({{item.x}}px) translateY({{item.y}}px);"></view>
          <view class="orbit-center"></view>
        </view>
        <view ink:if="{{variant === 'book'}}" class="overlay book">
          <view class="open-book">
            <view class="book-half"><view class="book-line"></view><view class="book-line"></view><view class="book-line short-line"></view></view>
            <view class="book-half"><view class="book-line"></view><view class="book-line"></view><view class="book-line short-line"></view></view>
          </view>
          <view class="page-anchor"><view class="turning-page" style="transform: scaleX({{pageScale}}); opacity: {{pageOpacity}};"><view class="turn-line"></view><view class="turn-line"></view></view></view>
        </view>
      </view>
      <text class="loading-title">正在识别照片中的物品……</text>
      <view class="loading-progress">
        <view class="progress-track"><view class="progress-fill" style="width: {{unknown ? 0 : percent}}%;"></view></view>
        <text class="loading-count">{{unknown ? '已加载 —/—' : '已加载 ' + loaded + '/' + total}}</text>
      </view>
    </view>
    <view class="footer"><text class="footer-text">{{paused ? '预览已暂停 · 轻触继续' : '轻触暂停预览'}}</text></view>
  </view>
</page>
<style>
.shell { --ink: #40ff5e; --text: rgba(64,255,94,0.88); --muted: rgba(64,255,94,0.72); --line: rgba(64,255,94,0.24); width:100%; height:100%; box-sizing:border-box; padding:12px 16px; display:flex; flex-direction:column; gap:8px; color:var(--text); background-color:#000000; font-family:sans-serif; }
.header { height:32px; width:100%; flex-shrink:0; display:flex; flex-direction:row; align-items:center; }
.brand-name { font-size:17px; line-height:24px; font-weight:500; color:var(--ink); }
.content { width:100%; flex-grow:1; flex-shrink:1; flex-basis:0; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:24px; }
.symbol-stage { width:120px; height:64px; flex-shrink:0; display:flex; justify-content:center; align-items:center; }
.loading-title { width:100%; font-size:19px; line-height:28px; text-align:center; color:var(--text); }
.loading-progress { width:252px; display:flex; flex-direction:column; align-items:center; gap:12px; }
.progress-track { width:100%; height:3px; background-color:var(--line); border-radius:2px; }
.progress-fill { height:3px; background-color:var(--ink); border-radius:2px; transition:width 320ms ease; }
.loading-count { width:100%; font-size:12px; line-height:18px; font-family:monospace; text-align:center; color:var(--muted); }
.footer { height:24px; flex-shrink:0; display:flex; align-items:center; justify-content:center; }
.footer-text { font-size:12px; line-height:18px; color:var(--muted); text-align:center; }
.cards { display:flex; flex-direction:row; gap:10px; align-items:center; }
.tile { width:24px; height:34px; box-sizing:border-box; border:1px solid var(--ink); border-radius:4px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:5px; transition:opacity 1200ms ease, transform 1200ms ease; }
.tile-line { width:12px; height:1px; background-color:var(--ink); opacity:0.65; }
.short-line { width:8px; }
.overlay { display:flex; align-items:center; justify-content:center; }
.scan { width:76px; height:56px; }
.corner-h { position:absolute; width:12px; height:1px; background-color:var(--ink); opacity:0.6; }
.corner-v { position:absolute; width:1px; height:12px; background-color:var(--ink); opacity:0.6; }
.object-mark { position:absolute; width:26px; height:26px; display:flex; flex-direction:column; align-items:center; gap:4px; opacity:0.24; }
.object-circle { width:12px; height:12px; border:1px solid var(--ink); border-radius:50%; }
.object-base { width:24px; height:1px; background-color:var(--ink); }
.scan-line { position:absolute; width:62px; height:1px; background-color:var(--ink); opacity:0.8; transition:transform 600ms linear; }
.orbit { width:60px; height:60px; }
.orbit-guide { position:absolute; width:48px; height:48px; border:1px solid var(--line); border-radius:50%; }
.orbit-dot { position:absolute; width:4px; height:4px; background-color:var(--ink); border-radius:50%; transition:opacity 500ms ease; }
.orbit-center { position:absolute; width:10px; height:10px; border:1px solid var(--ink); border-radius:2px; opacity:0.6; }
.book { width:76px; height:52px; }
.open-book { display:flex; flex-direction:row; width:56px; height:36px; opacity:0.45; }
.book-half { width:28px; height:36px; border:1px solid var(--ink); border-radius:3px; box-sizing:border-box; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:5px; }
.book-line { width:14px; height:1px; background-color:var(--ink); opacity:0.65; }
.page-anchor { position:absolute; width:0; height:38px; }
.turning-page { width:28px; height:38px; box-sizing:border-box; border:1px solid var(--ink); border-radius:3px; background-color:rgba(64,255,94,0.06); transform-origin:left center; transition:transform 600ms ease, opacity 600ms ease; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:6px; }
.turn-line { width:14px; height:1px; background-color:var(--ink); opacity:0.5; }
</style>
