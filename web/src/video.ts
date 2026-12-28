// SPDX-License-Identifier: MIT

/**
 * Full-screen video player overlay with custom controls: play/pause, seek with
 * buffer display, ±10s skip, volume/mute, playback rate, PiP, fullscreen and
 * keyboard shortcuts. Playback position is persisted to the backend.
 */
import {
  getCrop,
  getItem,
  convertProgress,
  getSkip,
  hlsTimeline,
  hlsUrl,
  keyframeStart,
  listSubs,
  playsHLS,
  PLAY_AFTER,
  previewUrl,
  recordPlay,
  remuxUrl,
  savePosition,
  streamUrl,
  subUrl,
  setFlags,
  transcodeUrl,
  type Item,
  type Subtitle,
  qualityLadder,
  frameUrl,
  canDelete,
} from './api';
import { deleteWithConfirmation } from './deletedialog';
import { SeekFrames, momentAt, previewBox, previewLeft, type PreviewBox } from './seekframe';
import {
  airPlaySupported,
  playingRemotely,
  remotePlaybackSupported,
  showAirPlayPicker,
  watchAirPlay,
  watchRemoteState,
} from './airplay';
import { Cast, fillReceiverMenu, knownRenderers, renderers, renderersPending } from './cast';
import { CastTransport, type CastHooks } from './casting';
import type { CastStatus, RendererInfo } from './types.gen';
import { preferredLang, rememberTrack, rememberedTrack } from './audiopref';
import { claimMediaKeys, setPlaybackState } from './mediakeys';
import { canFeed, FedSource } from './mse';
import { playingVideo } from './nowplaying';
import { SpectrumPanel, spectrumTakesOutput } from './visualizer';
import { holdScroll, releaseScroll } from './scrollhold';
import { modalFocus, nativeControlKey } from './modal';
import { clamp, esc, formatDuration } from './format';
import { icons } from './icons';
import { damaged, findKind, type ItemSource } from './sources';
import {
  mediaErrorText,
  framesReported,
  audioSilent,
  menuShift,
  shouldSave,
  PLAYER_KEYS,
  cropScale,
  fitShape,
  shapeChoices,
  shapeRatio,
  pickAudioTrack,
  playButtonIcon,
  trackLabel,
  decodesHEVC,
  castAudioChoice,
  convertMode,
  conversionForDelivery,
  opensDirectly,
  pictureRoute,
  plannedRoute,
  readFault,
  resumeStart,
  sourceStart,
  playsOnReceiver,
  qualityChoices,
  qualityLabel,
  receiverPress,
  rewrapWorthTheWait,
  wantsFaststart,
  type CropBox,
} from './playback';
import { forget, recall, remember } from './remember';
import { SlideDeck, watchSwipes } from './swipe';
import { holdThumbs, releaseThumbs } from './thumbs';
import { reportFault } from './report';
import { marksEmpty, skipOffer, startAfterIntro, type Marks, type SkipOffer } from './skips';
import { showToast } from './toast';
import { shareItem } from './links';

export interface VideoOpts {
  /**
   * The listing the item was opened from, so a swipe can step to the video
   * next to it and a finished one can roll on by itself.
   */
  nav?: { src: ItemSource; index: number };
  /** Last saved position for an item, if any. Asked per item, not once. */
  resumeFor?: (id: string) => { t: number; d: number } | undefined;
  /** Called (throttled) whenever a position is persisted. */
  onPosition?: (id: string, t: number, d: number) => void;
  onClose?: () => void;
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

/**
 * The rung of the bitrate ladder the viewer chose, in kbit/s, and 0 for the
 * film's own rate. Kept for the session rather than per film: a viewer who
 * picked a rung on a slow link is on that link for the next film too, and
 * asking again each time is the same annoyance the soundtrack memory
 * exists to end. Not written down, since the link is the day's and not the
 * viewer's — the pill on the bar says what is in force.
 */
let chosenKbps = 0;
/**
 * How long an audio-only conversion is given to produce a picture before it
 * is taken for one that never will. Long enough for ffmpeg to start and a
 * frame to arrive over a slow link; short enough that nobody waits it out
 * twice.
 */
const AUDIO_MODE_GRACE_MS = 8000;

/**
 * Whether this browser has been shown to give a *video* element's audio to the
 * page at all.
 *
 * Measured once and remembered for the session: WebKit on a phone accepts the
 * routing for a video and passes nothing — the film plays out of the speakers
 * and the analyser reads digital silence for ever — while the same browser,
 * the same graph and the same page do it perfectly well for the music bar's
 * audio elements. So it is the element kind that decides, which is nothing a
 * feature test can ask about beforehand and only playing can answer.
 *
 * Once one film has answered it, later ones are not offered the button: a
 * control that cannot do anything is worse than none, which is the judgement
 * the receiver button already makes. It stays offered until then, because the
 * panel is where the explanation is written and a viewer should get to read
 * it once rather than be told nothing.
 */
let videoAudioIsReadable = true;

/**
 * How often to ask whether the soundtrack-converted file is ready.
 *
 * The ask is itself the thing that starts it being made, and the server keeps
 * making it after whoever asked has gone — so this is a poll rather than one
 * long wait, which nothing in between (a proxy, a phone changing network)
 * can quietly drop without it being retried.
 */
const SOUND_FIX_POLL_MS = 5000;
/**
 * How long one of those asks may hang before it is given up on and retried.
 * A file already made answers in milliseconds; one still being made would
 * hold the connection for the whole conversion, and a browser has only a
 * handful of those to give the page.
 */
const SOUND_FIX_WAIT_MS = 4000;

const SAVE_EVERY_MS = 5000;
/** Quiet time after which the controls and the pointer withdraw. */
const HIDE_CONTROLS_MS = 2600;
/**
 * How much playback a new source gets before the decode check asks about
 * it. The frame counter starts again at zero for every source, and a check
 * landing between the seek and the first decoded frame reports failure about
 * a file that is about to play — and sends it to be re-encoded for nothing.
 */
const DECODE_SETTLE_S = 1.5;


/**
 * How many times a conversion is picked up again after its feed came apart.
 *
 * Bounded because a feed that fails the moment it is made would otherwise
 * loop: twice is enough for the transient things — a dropped fetch, a
 * buffer that refused an append — and a third failure is a real one, which
 * goes through the ordinary error route and is reported.
 */
const FEED_RETRIES = 2;

/**
 * How often a television is actually asked where it has got to, in seconds
 * of the clock this player carries forward between answers. Every second
 * would be a SOAP round trip per second for a film that runs for hours; the
 * readout does not need it and neither does the set.
 */
const CAST_POLL = 4;

export function openVideo(item: Item, opts: VideoOpts = {}): void {
  new VideoOverlay(item, opts);
}

/**
 * Run `tick` every `ms` until the returned function is called, and at once
 * when `now` is set. Three things in the player poll — the progress badge,
 * the soundtrack file, the television — and each used to keep its own
 * timer id and clear it in three places; one that goes wrong is a poll that
 * outlives the file it was about.
 */
function poll(ms: number, tick: () => void, now = false): () => void {
  if (now) tick();
  const id = window.setInterval(tick, ms);
  return () => window.clearInterval(id);
}

class VideoOverlay {
  private root: HTMLElement;
  private releaseFocus: () => void = () => {};
  private video: HTMLVideoElement;
  private seekEl: HTMLElement;
  private seekFill: HTMLElement;
  private seekBuf: HTMLElement;
  private timeEl: HTMLElement;
  private playBtn: HTMLButtonElement;
  private muteBtn: HTMLButtonElement;
  private volSlider: HTMLInputElement;
  private rateBtn: HTMLButtonElement;
  private ccBtn: HTMLButtonElement;
  private subMenu: HTMLElement;
  private airplayBtn!: HTMLButtonElement;
  private vizBtn!: HTMLButtonElement;
  private spectrum!: SpectrumPanel;
  /**
   * Whether the sound has been routed into the analyser. It cannot be
   * undone, and what it costs is the element's own AirPlay route — so this
   * is remembered to keep a button that can no longer work off the screen.
   */
  private routed = false;
  private castMenu!: HTMLElement;
  private onTv!: HTMLElement;
  /**
   * What is wrong with this file, when nothing can be done about it: a disk
   * that will not hand it over, a format nothing here can play. Persistent
   * where a toast is not, since the viewer is looking at a picture that is
   * never going to start.
   */
  private faultEl!: HTMLElement;
  /** Whether the file has been asked for at all yet, once per file. */
  private readChecked = false;
  /**
   * Nothing more is to be tried for this file: it cannot be read, or nothing
   * here plays it. Every route that would start another stream stands down
   * on it, or the codecs arriving a moment after the verdict would start a
   * conversion of a file the disk will not hand over.
   */
  private faulted = false;
  /**
   * The television this film is playing on, if it is not playing here.
   *
   * While this is set the element is paused and holding nothing, and every
   * part of the transport answers for the set instead: the clock is the one
   * the transport carries (casting.ts, the same one the music bar uses) —
   * what the set last reported, moved on a second at a time between polls,
   * since a readout that only moved every few seconds would look broken —
   * and the buttons are requests to it rather than actions on an element.
   */
  private tv: CastTransport<Cast> | null = null;
  /** What the player does with what the set says; the transport decides what it means. */
  private readonly castHooks: CastHooks = {
    seeking: () => this.seeking,
    onClock: () => this.paint(),
    onPoll: () => {
      this.playBtn.innerHTML = icons[playButtonIcon(this.tv?.playing ?? false)];
      this.persist(false);
    },
    // Stopped at the end is the film ending, and the season rolls on;
    // stopped half way is somebody with the remote, and the page stops
    // being one.
    onEnded: () => void this.rollOnSet(),
    onStopped: () => this.endCast(false),
  };
  // Which of the two kinds of receiver exist. Either shows the button, so
  // neither may write its visibility directly — the browser answers "no
  // AirPlay" long after the network has answered "here is a television".
  private browserReceiver = false;
  private netReceivers = false;
  /** Whether this file has been counted, and where its playing began. */
  private played = false;
  private playFrom = -1;
  /**
   * The set's volume is a SOAP round trip per change, and a slider being
   * dragged changes dozens of times a second: the level is sent once the
   * finger has settled, and the last value wins.
   */
  private castVolTimer = 0;
  private audioBtn!: HTMLButtonElement;
  private audioMenu!: HTMLElement;
  /** Which soundtrack the viewer should hear, as ffmpeg numbers them. */
  private audioTrack = 0;
  /**
   * Which soundtrack the stream on the element actually carries, or null
   * before anything settled it. The menu marks audioTrack, so the two must
   * be brought together — natively where the browser exposes its audio
   * tracks, by the rewrap or the conversion otherwise — or the menu shows a
   * choice that is not what is playing (see applyAudioChoice).
   */
  private appliedTrack: number | null = null;
  /** Where the picture sits inside this file's frame, once the server says. */
  private crop: CropBox | null = null;
  /** Whether the borders are being trimmed, as the owner last left it. */
  private cropping = false;
  private cropBtn!: HTMLButtonElement;
  /**
   * The shape the owner says this picture is ("16:9"; Flags.aspect), where
   * the file declares a wrong one — '' for the file's own. Kept per file,
   * as the rotation is.
   */
  private aspect = '';
  private shapeBtn!: HTMLButtonElement;
  private shapeMenu!: HTMLElement;
  private fsBtn: HTMLButtonElement;
  private centerFlash: HTMLElement;
  private titleEl: HTMLElement;
  private dlLink: HTMLAnchorElement;
  // The still that covers the picture while a file is being loaded, and the
  // three layers a drag moves. Without them a switch is a black rectangle
  // for as long as the next file takes to open.
  private poster: HTMLImageElement;
  // What a conversion is doing, while it is doing it. A file that has to be
  // converted before it can be played takes seconds to tens of seconds, and
  // a spinner for that long is indistinguishable from a failure.
  private prep: HTMLElement;
  private prepMsg: HTMLElement;
  private stopPrep: () => void = () => {};
  private prepGen = 0;
  /** Stops the cast-preparation poll; see countCastPreparation. */
  private stopCount: () => void = () => {};
  /** The in-flight metadata fetch for the current file, shared and cleared per file. */
  private refreshing: Promise<void> | null = null;
  private slideCur: HTMLCanvasElement;
  /** The keys, listed on request. */
  private helpEl!: HTMLElement;
  /** The menus, so dismissing, closing and asking about them is one loop. */
  private menus: Array<{ el: HTMLElement; button: HTMLElement }> = [];
  private qualityBtn!: HTMLElement;
  private qualityMenu!: HTMLElement;
  /**
   * The conversion being fed to the element by the page (mse.ts), where
   * one is; null while the element fetches its own source. It is stopped
   * wherever the source changes — startSource, beginFile and close — so a
   * fetch cannot go on filling a buffer nothing is reading.
   */
  private feed: FedSource | null = null;
  /** Puts down the receiver watch armed on the element. */
  private stopAirPlayWatch: () => void = () => {};

  // Where this item sits in the listing it was opened from, and the token
  // that drops a step whose search was overtaken by a later one.
  private navIndex = -1;
  private stepGen = 0;
  /** The position saved for the item on screen, if any. */
  private resume?: { t: number; d: number };

  private hideTimer = 0;
  private saveTimer = 0;
  private lastSaved = -1;
  private seeking = false;
  /** Where the finger is on the bar while a converted stream is being scrubbed. */
  private seekAt = 0;
  /**
   * The frame under the pointer on the bar (seekframe.ts): the box and the
   * picture in it, the frames of this film, the box's size for as long as it
   * is up, the moment under the pointer and the one whose frame is up, and a
   * generation so a frame decoded late cannot replace a later one.
   */
  private previewEl!: HTMLElement;
  private previewFrame!: HTMLElement;
  private previewImg!: HTMLImageElement;
  private previewTime!: HTMLElement;
  private frames!: SeekFrames;
  private previewGeom: PreviewBox | null = null;
  private previewMs = -1;
  private previewShownMs = -1;
  private previewGen = 0;
  private closed = false;

  // Transcode fallback: when the browser cannot decode the video track
  // (black picture, e.g. MPEG-4 Part 2 or HEVC), playback switches to the
  // server's live H.264 stream. That stream has no ranges, so seeking
  // reopens it at an offset and tcOffset maps element time to media time.
  // Rewrapping is tried before converting, once per file: the browser
  // refusing a container says nothing about the streams inside it.
  private remuxed = false;
  private transcoding = false;
  // Which conversion route is in use, and whether the segmented one has
  // already let this file down — a browser that says it plays HLS and does
  // not should still end up watching something.
  private usingHLS = false;
  private hlsFailed = false;
  // Whether the segmented stream keeps the film's own clock: its playlist
  // is then the whole film, the element's time is the film's, and a seek is
  // the element's own (hlsClock). Otherwise the stream begins at the seek
  // and tcOffset says where.
  private hlsFilm = false;
  private tcMode: 'full' | 'audio' = 'full';
  private tcOffset = 0;
  private tcGen = 0; // drops the answer of a seek that a newer one replaced
  private decodeChecked = false;
  // The element's clock at the last tick, and how many times a broken feed
  // has been picked up again for this file. Both are per file (beginFile).
  private lastTick = -1;
  private feedRetries = 0;
  // Where this episode's opening and closing credits are, as the server
  // found them (skips.ts), and which skip is on offer at the moment.
  private marks: Marks | null = null;
  private offer: SkipOffer = null;
  // Set for the step that skips the credits, and read by the file it lands
  // on: the viewer asked to skip, and the next episode's intro goes with
  // it — once, so a viewer who then seeks back into it meant to.
  private arrivedFromCredits = false;
  private skipIntroOnArrival = false;
  private skipBtn!: HTMLElement;
  /** Timer behind an audio-only conversion; see watchAudioMode. */
  private audioWatch = 0;
  // The upgrade from the piped soundtrack conversion to the file of it: the
  // timer that keeps asking, and the request in flight, so both can be
  // dropped the moment the file being played changes.
  private soundFixPolling = false;
  private stopSoundFixPoll: () => void = () => {};
  private soundFixAsk: AbortController | null = null;
  /** Hands the media keys back to whatever had them before. */
  private releaseKeys: () => void = () => {};
  /**
   * Where the file now loading should start, from what was saved for it —
   * and whether the element is showing that file yet.
   *
   * Until it is, `video.currentTime` still reads the *previous* file's
   * position, and every route that switches source asked the element where
   * it was. A container the browser will not open never reaches the element
   * at all, so its conversion opened at wherever the last file happened to
   * be: step back to a shorter one and it began past its end, ended at
   * once, and rolled straight on to the next — which made moving to the
   * previous video look as though it did nothing.
   */
  private startAt = 0;
  private sourced = false;
  /**
   * How far playback must have got before the decode check is worth asking.
   * The frame counter starts at zero for every new stream, so asking too
   * soon reports "nothing decoded" about one that is merely still starting.
   */
  private checkAt = 0.5;

  private subs: Subtitle[] = [];
  private subIndex = -1; // -1 = subtitles off
  /** Which source the subtitle is to come back for (startSource). */
  private subsGen = 0;

  private rotation = 0; // quarter turns; a viewing aid for sideways footage

  /**
   * Lay the picture out as the owner has said it is: turned, reshaped and
   * trimmed. The poster follows the turn and the shape, being that picture
   * until the file renders (and for the whole of a film on a television).
   */
  private applyPicture(): void {
    const v = this.video;
    // The file's own black borders are pushed off the edges by scaling the
    // picture about its centre; the overlay clips what goes past. Composed
    // with the turn rather than fighting it: both are transforms of the same
    // element, and the scale is written last so it applies first.
    const scale = this.cropping ? this.cropScaleNow(this.crop) : 1;
    v.classList.toggle('cropped', scale > 1);
    this.cropBtn.classList.toggle('active', this.cropping && scale > 1);
    this.place(v, this.rotation, shapeRatio(this.aspect), scale > 1 ? `scale(${scale.toFixed(4)})` : '');
    this.place(this.poster, this.rotation, shapeRatio(this.aspect));
  }

  /**
   * Place a picture — the element, or the still standing in for it — turned
   * by `deg` and, where `shape` is not 0, drawn at that shape (width over
   * height) instead of its own; `extra` is a transform applied before both.
   *
   * Left alone, the element fills the overlay and fits its own shape inside
   * it. A quarter-turned one keeps its unturned layout box, so it is sized to
   * the overlay's swapped axes, taken out of flow and centred, and turned
   * about that centre. A reshaped one is placed the same way, at the largest
   * box of the shape that fits (fitShape), and fills it: what the file
   * declares is the one thing the owner has said is wrong, so the element is
   * given the shape rather than asked for its own.
   */
  private place(el: HTMLElement, deg: number, shape: number, extra = ''): void {
    const odd = deg % 180 !== 0;
    const areaW = odd ? this.root.clientHeight : this.root.clientWidth;
    const areaH = odd ? this.root.clientWidth : this.root.clientHeight;
    const placed = odd || shape > 0;
    const box = fitShape(shape, areaW, areaH);
    el.classList.toggle('placed', placed);
    el.classList.toggle('reshaped', shape > 0);
    el.style.width = placed ? `${Math.round(box.w)}px` : '';
    el.style.height = placed ? `${Math.round(box.h)}px` : '';
    el.style.transform = [placed ? 'translate(-50%, -50%)' : '', deg ? `rotate(${deg}deg)` : '', extra]
      .filter(Boolean)
      .join(' ');
  }

  /**
   * Ask where the picture really is, and trim to it unless the owner said
   * not to. The answer costs the server a few seconds of ffmpeg once per
   * file and nothing afterwards, so it is asked for every video rather than
   * on demand — a border nobody has to think about is the point.
   */
  private async findBorders(item: Item): Promise<void> {
    let box: CropBox;
    try {
      box = await getCrop(item.id);
    } catch {
      return; // no borders known; the film plays as the file describes it
    }
    if (this.closed || this.item.id !== item.id) return;
    this.crop = box;
    // Offered only where there is something to offer, which depends on the
    // screen as much as on the file — see cropScale.
    this.cropBtn.hidden = this.cropScaleNow(box) === 1;
    this.applyPicture();
  }

  /** What trimming this file would buy on the screen it is being shown on. */
  private cropScaleNow(box: CropBox | null): number {
    if (!box) return 1;
    const odd = this.rotation % 180 !== 0;
    const w = odd ? this.root.clientHeight : this.root.clientWidth;
    const h = odd ? this.root.clientWidth : this.root.clientHeight;
    // The size the element lays the picture out at, which for anamorphic
    // video — every DVD — is not the size it is stored at, and for a picture
    // the owner has reshaped is that shape. Zero until the metadata is in,
    // and then cropScale falls back to the frame's own dimensions;
    // loadedmetadata asks again.
    const shape = shapeRatio(this.aspect);
    const shown = shape > 0 ? { w: shape, h: 1 } : { w: this.video.videoWidth, h: this.video.videoHeight };
    return cropScale(box, w, h, shown);
  }

  /** Keep or trim this file's borders, and remember which. */
  private toggleCrop(): void {
    this.cropping = !this.cropping;
    this.cropBtn.classList.toggle('active', this.cropping);
    this.applyPicture();
    const id = this.item.id;
    void setFlags(id, { nocrop: !this.cropping }).then((flags) => {
      if (!this.closed && this.item.id === id) this.item.nocrop = flags[id]?.nocrop ?? false;
    });
  }

  /**
   * The shape menu, built as it opens: what the file's own shape is comes
   * with its metadata (the library's reading is the coded size, which for a
   * DVD is not the shape), and the menu leaves out a shape the file already
   * is (shapeChoices).
   */
  private toggleShapeMenu(show = !!this.shapeMenu.hidden): void {
    if (show) {
      const v = this.video;
      const it = this.item;
      const own =
        v.videoWidth > 0 && v.videoHeight > 0
          ? v.videoWidth / v.videoHeight
          : it.width && it.height
            ? it.width / it.height
            : 0;
      this.shapeMenu.innerHTML = shapeChoices(own, this.aspect)
        .map(
          (c) =>
            `<button class="vo-menu-item${c.value === this.aspect ? ' on' : ''}" data-aspect="${esc(c.value)}">${esc(c.label)}</button>`,
        )
        .join('');
      for (const el of this.shapeMenu.querySelectorAll<HTMLElement>('[data-aspect]')) {
        el.addEventListener('click', () => {
          this.selectShape(el.dataset.aspect ?? '');
          this.toggleShapeMenu(false);
        });
      }
    }
    this.toggleMenu(this.shapeMenu, this.shapeBtn, show);
  }

  /**
   * Show the picture at another shape, and remember it for the file.
   *
   * A conversion that squeezed a widescreen film into a 4:3 frame squeezed
   * it for every player and every viewer, so, like a turn, this corrects the
   * file rather than one sitting, and is kept with the owner's other flags.
   * Failing to write it down is not worth interrupting anyone over.
   */
  private selectShape(aspect: string): void {
    if (aspect === this.aspect) return;
    this.aspect = aspect;
    this.shapeBtn.classList.toggle('active', aspect !== '');
    if (this.crop) this.cropBtn.hidden = this.cropScaleNow(this.crop) === 1;
    this.applyPicture();
    const id = this.item.id;
    void setFlags(id, { aspect }).then((flags) => {
      if (!this.closed && this.item.id === id) this.item.aspect = flags[id]?.aspect ?? '';
    });
  }

  /**
   * Playback has moved to a television, or come back from one.
   *
   * A receiver decodes what it decodes and never says which — so a file in a
   * codec it is unlikely to have is converted the moment it is sent there,
   * rather than arriving as sound with a black screen behind it. AV1 is the
   * case that bites: a recent phone plays it perfectly and the set it is
   * being sent to has no decoder for it at all.
   *
   * Coming back is left alone. The conversion plays here as well as the file
   * did, and switching source twice for one gesture is a stall each way.
   */
  private onRemoteChange = (): void => {
    if (!playingRemotely(this.video) || this.transcoding) return;
    if (playsOnReceiver(this.item.vcodec)) return;
    showToast('Converting for the television…', 4000);
    this.fallbackToTranscode('full');
  };

  // ---- playing to a television ------------------------------------------

  /**
   * Offer the button where there is something to send to.
   *
   * Two different things can put it on screen and they are asked in
   * different ways: the browser answers about its own receivers when it
   * feels like it (watchAirPlay), and the network is asked about renderers
   * here. Either is reason enough for the button; which of them it opens is
   * decided when it is pressed.
   */
  private async findReceivers(): Promise<void> {
    const found = await renderers();
    if (this.closed) return;
    // Rebuilt even when nothing answered: a menu opened during the search
    // says "Looking…" until it is told.
    this.buildCastMenu(found);
    if (found.length === 0) return;
    this.netReceivers = true;
    this.showReceiverButton();
  }

  private showReceiverButton(): void {
    // A receiver the browser hands the element to has nothing to take once
    // the sound has been *moved* inside a Web Audio graph, so that button
    // goes rather than staying on screen doing nothing. Where the sound was
    // copied instead the element still has its route and keeps the button. A television driven over DLNA
    // is untouched — the set fetches the file itself and this element is
    // not involved — so the button stays wherever one of those was found.
    // And nothing either while a conversion is fed to the element by the
    // page: AirPlay and remote playback hand a set a URL, and an object URL
    // is not one a set can fetch. A television over DLNA is still offered,
    // the set fetching the file itself.
    const browser = this.browserReceiver && !this.routed && this.feed === null;
    this.airplayBtn.hidden = !(browser || this.netReceivers);
  }

  /**
   * Show the spectrum of what is playing, or put it away.
   *
   * The same analyser the music bar uses, on the film's own soundtrack. Two
   * things are worth knowing before pressing it, and the tooltip says the
   * first: routing an element into Web Audio **cannot be undone**, and it
   * spends that element's AirPlay route — so the receiver button goes once
   * this is opened, until the film is reopened. Casting to a television is
   * unaffected, that being the server's business and not this element's.
   *
   * The second is why it is refused while a set is playing: the element is
   * paused and holding nothing, the sound is coming out of the television,
   * and the graph would draw a flat line.
   */
  private toggleViz(): void {
    if (this.spectrum.isOpen) {
      this.spectrum.close();
      return;
    }
    if (this.tv) return;
    if (!this.spectrum.open([this.video])) {
      showToast('This browser cannot show the spectrum', 3000);
      return;
    }
    // Only where the sound had to be moved rather than copied: elsewhere the
    // element keeps its own output and its own route with it.
    this.routed = this.spectrum.viz.movedOutput;
    this.showReceiverButton();
  }

  /**
   * Dim the button while a television is playing the film. The element here
   * is paused and holding nothing — the set fetched the file itself — so
   * the graph would draw a flat line. Dimmed rather than removed: a control
   * that vanishes and comes back reads as a fault.
   */
  private syncCastControls(): void {
    // Only for a film that has not asked yet: the panel now open on the one
    // that did is carrying the explanation, and taking it away mid-sentence
    // would be the fault this is meant to end.
    if (!videoAudioIsReadable && !this.spectrum.isOpen) this.vizBtn.hidden = true;
    this.vizBtn.disabled = this.tv != null;
    this.vizBtn.title = this.vizBtn.disabled
      ? 'The spectrum is of what this page is playing'
      : spectrumTakesOutput(this.video)
        ? 'Spectrum — ends AirPlay for this film until it is reopened'
        : 'Spectrum';
    // The speed is the element's, and the element is not what is playing.
    this.rateBtn.disabled = this.tv != null;
    this.rateBtn.title = this.tv ? 'The speed is the television\'s' : 'Playback speed';
    // A set fetches the file itself; there is no stream of ours to lower.
    (this.qualityBtn as HTMLButtonElement).disabled = this.tv != null;
    this.qualityBtn.title = this.tv ? 'The television plays the file itself' : 'Bitrate: lower it on a slow connection';
  }

  private buildCastMenu(found: RendererInfo[]): void {
    fillReceiverMenu(this.castMenu, found, {
      here: this.tv != null,
      currentId: this.tv?.cast.renderer.id ?? null,
      picker: airPlaySupported(this.video) || remotePlaybackSupported(this.video),
      searching: renderersPending(),
      onPick: (target) => void this.startCast(target),
      onHere: () => {
        this.toggleCastMenu(false);
        this.endCast(true);
      },
      onPicker: () => {
        this.toggleCastMenu(false);
        showAirPlayPicker(this.video);
      },
    });
  }

  private markCastMenu(): void {
    for (const el of this.castMenu.querySelectorAll('[data-rid]')) {
      el.classList.toggle('on', (el as HTMLElement).dataset.rid === this.tv?.cast.renderer.id);
    }
  }

  private toggleCastMenu(show = !!this.castMenu.hidden): void {
    this.toggleMenu(this.castMenu, this.airplayBtn, show);
  }

  /**
   * Hand this film to a television.
   *
   * What is playing here stops, because the set is about to play the same
   * thing and two copies of one film in one house is not a feature. The
   * position goes with it: the whole point of the transport being the
   * server's is that the film carries on from where the viewer was.
   */
  private async startCast(target: RendererInfo): Promise<void> {
    this.toggleCastMenu(false);
    const at = this.switchAt();
    const dur = this.totT() || (this.item.duration ?? 0) / 1000;
    this.video.pause();
    // Sent again — another soundtrack, the next episode — the last
    // transport stands down first, or its poll would report the set stopped
    // while this file is opening.
    this.tv?.stop();
    const tv = new CastTransport(new Cast(target, this.item.id), this.castHooks, { pollEvery: CAST_POLL });
    tv.begin(at, dur);
    this.tv = tv;
    this.root.classList.add('vo-casting');
    this.spectrum.close();
    this.syncCastControls();
    this.seekBuf.style.width = '0%';
    this.showPoster(this.item);
    // And nothing is still waiting to hand the element something: the
    // soundtrack conversion polls for a file that is minutes away, and it
    // would arrive to find the film playing in the next room.
    this.stopSoundFix();
    this.stopPrep();
    this.onTv.hidden = false;
    this.onTv.textContent = `Opening on ${target.name}…`;
    this.playBtn.innerHTML = icons[playButtonIcon(true)];
    this.markCastMenu();
    this.paint();

    // Counted here rather than after five seconds of playing: the set is
    // playing it and this page has no clock on it to wait for.
    if (!this.played) {
      this.played = true;
      recordPlay(this.item.id);
    }
    try {
      // The set draws the subtitle this viewer chose — sidecar or embedded,
      // the numbering is the listing's own — or none where they turned them
      // off; it has no way to choose one for itself. Nor can it be told
      // which soundtrack, so that choice travels as the file it is given
      // (castSource), and it is named only where it differs from the
      // default the set would pick anyway (castAudioChoice, tested).
      // The set is not given the URL until whatever it is being given
      // exists, and for a soundtrack copied out of a 25 GB release that is a
      // minute or two of a label that says only "Opening". The copy reports
      // how far it has got through the same endpoint the player's own waits
      // use, so the label can count it out.
      // Held in a field, not a local, so close() can stop it: copying a
      // 25 GB release is minutes, and a viewer who leaves must not leave the
      // poll running.
      this.stopCount();
      this.stopCount = this.countCastPreparation(target.name);
      let started: CastStatus | null;
      try {
        started = await tv.cast.start(
          at,
          this.subIndex >= 0 ? String(this.subIndex) : 'off',
          castAudioChoice(this.item.tracks ?? [], this.audioTrack),
        );
      } finally {
        this.stopCount();
      }
      // What the set could not be given. A television plays what is in the
      // file and has no menu to change it, so a soundtrack that could not be
      // copied out is a film in the wrong language with a menu on this side
      // insisting otherwise — which is worth a sentence.
      if (started?.note) showToast(started.note, 5000);
    } catch (err) {
      if (this.closed || this.tv !== tv) return;
      // A set that will not play it says so on our behalf; coming back here
      // is better than a screen that says it is playing somewhere it is not.
      this.onTv.textContent =
        err instanceof Error && err.message ? err.message : `${target.name} would not play this`;
      window.setTimeout(() => {
        if (this.tv === tv) this.endCast(true);
      }, 4000);
      return;
    }
    if (this.closed || this.tv !== tv) return;
    this.onTv.textContent = `Playing on ${target.name}`;
    this.buildCastMenu(knownRenderers());
    tv.run();
  }

  /**
   * Stop playing to the set.
   *
   * resumeHere reopens the film in the player at the position the television
   * reached, which is what "play here instead" means; without it the player
   * simply stops being a remote control — the set was stopped by someone
   * else, or has reached the end.
   */
  private endCast(resumeHere: boolean): void {
    const tv = this.tv;
    const at = tv?.pos ?? 0;
    this.tv = null;
    this.syncCastControls();
    tv?.stop();
    tv?.cast.stop();
    this.root.classList.remove('vo-casting');
    this.onTv.hidden = true;
    this.markCastMenu();
    this.buildCastMenu(knownRenderers());
    if (resumeHere) {
      this.load(this.item, at);
      return;
    }
    // Not resuming — the set was stopped from its own remote, or a season
    // rolled on with nothing to follow. The element never showed this film,
    // so its poster stays up over a stale clock unless it is taken down; and
    // sourced/tcOffset still describe the pre-cast stream, which curT() would
    // otherwise report.
    this.hidePoster();
    this.sourced = false;
    this.tcOffset = 0;
    this.paint();
  }

  /**
   * Turn the picture, and remember it.
   *
   * Footage shot sideways is sideways every time it is opened, so this is a
   * correction to the file rather than a way of looking at it once — it is
   * kept with the other things the owner has said about the item, which
   * means the phone gets it right too. Failing to write it down is not worth
   * interrupting anyone over: the turn holds for this sitting either way.
   */
  private rotate(quarter: 1 | -1): void {
    this.rotation = (this.rotation + quarter * 90 + 360) % 360;
    this.applyPicture();
    this.flash(quarter > 0 ? icons.rotateCw : icons.rotateCcw);
    const id = this.item.id;
    void setFlags(id, { rotation: this.rotation / 90 }).then((flags) => {
      // Keep the item in step, so stepping away and back does not undo it.
      if (!this.closed && this.item.id === id) this.item.rotation = flags[id]?.rotation ?? 0;
    });
  }

  private onResize = (): void => this.applyPicture();

  /** Current position in media time. */
  private curT(): number {
    if (this.tv) return this.tv.pos;
    return this.tcOffset + this.video.currentTime;
  }

  /**
   * Where a change of source should pick up.
   *
   * Once the element is showing this file, that is wherever it has got to.
   * Before it is — a container the browser was never handed, routed straight
   * to a rewrap or a conversion — the element is still holding the position
   * of the file before it, and this file's own resume point is the answer.
   */
  private switchAt(): number {
    // A television playing this is the one thing that knows where it is:
    // after a season rolled on there the element never showed this file,
    // and asking it would restart the episode from its resume point.
    if (this.tv) return this.tv.pos;
    return this.sourced ? this.curT() : this.startAt;
  }

  /** Total duration in media time (probed metadata while transcoding). */
  private totT(): number {
    // A television measures the file itself and says so; until it has, what
    // the library measured is the better answer than the element's, which is
    // holding nothing at all.
    if (this.tv) return this.tv.dur || (this.item.duration ?? 0) / 1000;
    if (!this.transcoding) return Number.isFinite(this.video.duration) ? this.video.duration : 0;
    return (this.item.duration ?? 0) / 1000 || this.resume?.d || 0;
  }

  /** Seek to an absolute media time, reopening the transcode if needed. */
  private seekTo(t: number): void {
    if (this.tv) {
      // The set is asked, and the readout moves at once rather than waiting
      // a round trip and a poll to agree with the finger that moved it.
      this.tv.seek(t);
      this.paint();
      return;
    }
    // A stream on the film's own clock seeks like the file does: the
    // playlist is the whole film, and the server makes whatever segment the
    // element lands on as it is asked for.
    if (!this.transcoding || (this.usingHLS && this.hlsFilm)) {
      this.video.currentTime = t;
      return;
    }
    const tot = this.totT();
    void this.startTranscodeAt(clamp(t, 0, tot > 0 ? Math.max(0, tot - 1) : t));
  }

  /**
   * Reopen the conversion at t.
   *
   * When the video stream is copied, ffmpeg can only start on a keyframe, so
   * the stream really begins at the last one at or before t — up to ten
   * seconds earlier on a 4K release. Ask the server where that is and make it
   * the origin of the element's clock, so the position readout, the saved
   * resume point and the subtitle cues all describe the picture on screen.
   *
   * Landing on the exact frame asked for is not on offer: the conversion is
   * a live stream with no ranges, and the browser reports it as unseekable
   * (seekable is empty even where it has buffered), so the remainder cannot
   * be skipped from this side. Starting at the keyframe is what a copied
   * stream can do, and now it says so.
   */
  private async startTranscodeAt(t: number): Promise<void> {
    const gen = ++this.tcGen;
    const target = Math.max(0, t);
    let origin = target;
    if (this.tcMode === 'audio' && target > 0) {
      try {
        origin = (await keyframeStart(this.item.id, target)).start;
      } catch {
        // Without an answer the safest assumption is an accurate seek: the
        // timeline may be off, but nothing else breaks.
      }
      if (this.closed || gen !== this.tcGen) return; // a newer seek won
    }
    // Safari will not play the piped conversion at all — it opens with a
    // range request the pipe cannot answer — so it is given the same
    // conversion as segments. Where the server could decide every segment
    // up front the playlist is the whole film on the film's own clock, and
    // the element is simply put at the moment asked for; otherwise the
    // clock starts at the keyframe and the subtitles are rebased onto it,
    // because it is the same seek either way.
    this.usingHLS = playsHLS() && !this.hlsFailed;
    this.hlsFilm = false;
    // Ask for the conversion at the keyframe, not at the time that was
    // asked for. With the picture copied, ffmpeg can only start it on a
    // keyframe and takes the one at or before the seek — but it starts the
    // *soundtrack* where it was told, since that stream is re-encoded. Ask
    // for the seek itself and the two come out several seconds apart: the
    // subtitles follow the sound, which is right, and the picture is behind
    // both. Asking for the keyframe puts every stream at the same place,
    // which is also where the clock has been told the stream begins.
    if (this.usingHLS) {
      const url = hlsUrl(this.item.id, origin, this.tcMode, this.audioTrack, this.subIndex, chosenKbps);
      // The playlist says whose clock it keeps, and asking starts the
      // conversion there, so the element's own fetch finds it under way.
      const clock = await hlsTimeline(url);
      if (this.closed || gen !== this.tcGen) return; // a newer seek won
      this.hlsFilm = clock === 'film';
      this.tcOffset = this.hlsFilm ? 0 : origin;
      this.seekBuf.style.width = '0%';
      this.startSource(url, { track: this.audioTrack, at: this.hlsFilm ? target : undefined });
      this.retimeSubtitles();
      return;
    }
    this.tcOffset = origin;
    this.seekBuf.style.width = '0%';
    const url = transcodeUrl(this.item.id, origin, this.tcMode, this.audioTrack, chosenKbps);
    // A full conversion is H.264 and AAC, which is what the page can name
    // to a Media Source buffer, and feeding it that way is what ends the
    // pipe's re-reads (mse.ts). A soundtrack-only conversion copies the
    // picture through in whatever it was, and stays on the element's own
    // fetch — it upgrades itself to a file soon after in any case.
    if (this.tcMode === 'full' && canFeed()) {
      const id = this.item.id;
      const feed = new FedSource(url, {
        duration: Math.max(0, this.totT() - origin),
        // Where this stream begins in the film, and how to ask for it again
        // from further on: a connection that comes apart is then picked up
        // where the buffer ends, into the same buffer, and the viewer sees
        // nothing (mse.ts). Only once that is exhausted does the failure
        // reach onFeedError.
        origin,
        urlAt: (at) => transcodeUrl(id, at, this.tcMode, this.audioTrack, chosenKbps),
        onResume: (at) => {
          // Not a fault the viewer saw — the element played on out of what
          // it held — but the reason the log shows one conversion request
          // ending and another beginning in the middle of a film.
          reportFault({ what: 'feed-recovered', item: id, at: Math.round(at), route: `pipe/${this.tcMode}` });
        },
        onError: (why, status) => {
          if (this.closed || this.item.id !== id || this.feed !== feed) return;
          this.onFeedError(why, status);
        },
      });
      this.startSource(feed.attach(this.video), { track: this.audioTrack, feed });
    } else {
      this.startSource(url, { track: this.audioTrack });
    }
    this.retimeSubtitles(); // cues are absolute; this stream's clock is not
  }

  /**
   * Hand the element a source. Every route that changes what plays — the
   * file, the rewrap, the soundtrack file, the conversion — comes through
   * here, because each used to write the same five things and one of them
   * forgot the settle: a new stream is a new question about whether it
   * decodes, and asking before its first frame reports failure about a
   * file that is about to play. `at` is where it starts; `settle` is how
   * much playback the decode check waits for, from there; `track` is the
   * soundtrack the stream carries, which applyAudioChoice reads back.
   */
  private startSource(url: string, o: { at?: number; track?: number | null; settle?: number; feed?: FedSource }): void {
    // Not while a television is playing it. Every route into here means "the
    // viewer should be watching this now", and while a set holds the film
    // the viewer is watching the set — so handing the element a source puts
    // a second copy of the film on the air in the room. Measured: a
    // soundtrack conversion that landed after the cast had begun started
    // playing on the page, audible over the television, with the poster
    // still up so there was nothing on screen to say where it came from.
    // Guarded here because this is the one door: the sound fix, a change of
    // track, an escalation and the rewrap all come through it.
    if (this.tv) return;
    // Whatever was feeding the element stops before the source moves on,
    // fed or not: a fetch left running fills a buffer nothing reads.
    this.feed?.stop();
    this.feed = o.feed ?? null;
    this.hideSubtitles();
    this.video.src = url;
    // The subtitle comes back once the new stream has a picture to stand on,
    // and only for the newest source: one replaced before it loaded never
    // fires, and its listener must not light the next stream's early.
    const gen = ++this.subsGen;
    this.video.addEventListener(
      'loadeddata',
      () => {
        if (gen === this.subsGen && !this.closed) this.applySubtitle();
      },
      { once: true },
    );
    this.showReceiverButton();
    if (o.track !== undefined) this.appliedTrack = o.track;
    this.sourced = true;
    if (o.settle !== undefined) {
      this.decodeChecked = false;
      this.checkAt = (o.at ?? 0) + o.settle;
    }
    // Before metadata arrives this is the default playback start position,
    // which is what makes it survive the load the new source just started —
    // and a source that names none starts from its own beginning, said out
    // loud: WebKit carries the last source's start position over, and a
    // conversion whose clock begins at nought then read as being that far
    // in. Measured on a phone: a segmented stream opened at 7:26 failed over
    // to the pipe, the clock read 14:53, and that was the resume point
    // saved.
    this.video.currentTime = sourceStart(o.at);
    void this.video.play().catch(() => this.showControls());
  }

  /**
   * Whether the browser will even attempt this file's container.
   *
   * An empty answer from canPlayType is the browser's own definitive no, so
   * it is worth believing; anything else — including "maybe" — is left to
   * the element, which is the one that knows about the codecs inside.
   */
  private opensDirectly(item: Item): boolean {
    return opensDirectly(item.name, (t) => this.video.canPlayType(t));
  }

  /**
   * Go straight to a conversion, for a container the browser will not open.
   *
   * The rewrap comes first wherever it is worth the wait — always for a
   * browser whose only alternative is a pipe it cannot seek in, and up to a
   * size for one that can start on an HLS segment instead. What it buys is
   * the file itself, playing natively and seekable throughout, for a copy
   * that runs at disk speed. Past that size the segmented conversion starts
   * in a third of a second and is the better trade.
   */
  private async convertDirectly(): Promise<void> {
    if (rewrapWorthTheWait(this.item.size, playsHLS()) && this.tryRemux()) return;
    await this.convertForContainer();
  }

  /**
   * Rewrap rather than convert, when the container is the only problem.
   *
   * What comes back is an ordinary file — ranges, a length, seeking the
   * browser does itself — so none of the conversion's corrections apply:
   * the timestamps are the file's own, which leaves the clock, the resume
   * point and the subtitle cues already agreeing. It is also the only shape
   * iOS will play, since it will not touch a media URL that cannot answer a
   * range request, and a live conversion never can.
   *
   * Tried once per file, before the converter and never after it.
   */
  private tryRemux(mode?: 'track'): boolean {
    // A copy is exactly the thing that cannot help a stream that lies about
    // its reordering: the server would answer 404 to say so, but the
    // question need not be asked.
    if (this.remuxed || this.transcoding || this.item.reencode || this.faulted) return false;
    this.remuxed = true;
    // A rewrap is a new stream, and whether it decodes is a new question —
    // asked for because nothing decoded, it has to show that now it does,
    // after a moment of playback. The copy keeps one soundtrack, and it is
    // the chosen one: the server keys rewraps by track, and a dual-language
    // release rewrapped for its container used to come back always carrying
    // the first.
    this.startSource(remuxUrl(this.item.id, this.audioTrack, mode), {
      at: this.switchAt(),
      track: this.audioTrack,
      settle: DECODE_SETTLE_S,
    });
    this.watchConversion();
    return true;
  }

  /**
   * The browser could not open the file at all, so nothing has been decoded
   * and the usual evidence — a black picture, a silent soundtrack — does not
   * exist. What decides the conversion here is what the file holds.
   *
   * H.264 is decoded everywhere, so when that is the picture, only the
   * container and the soundtrack are in the way and the picture is copied:
   * measured on a 1080p film, that is the difference between a conversion
   * that keeps well ahead of playback and one that re-encodes every frame of
   * a picture the browser was always able to show. The codecs are worth
   * waiting for when they are not known yet, since guessing wrong here costs
   * far more than the request does.
   */
  private async convertForContainer(): Promise<void> {
    if (!this.item.vcodec) await this.refreshItem();
    if (this.closed) return;
    // Nothing has decoded here — the browser would not open the container —
    // so nothing about the picture is proven, and only one positively known
    // to play is copied through. That is not the question `trackMode` asks,
    // where the file is already on screen and the picture is proven by being
    // there; collapsing the two sent a WMV to be copied into a container that
    // cannot hold it.
    this.fallbackToTranscode(
      convertMode(this.item.vcodec, (t) => this.video.canPlayType(t), false, this.item.reencode),
    );
  }

  /**
   * Switch to the server-side conversion, keeping the current position.
   * 'audio' re-encodes only the soundtrack (picture was fine); 'full' also
   * re-encodes the video.
   */
  private fallbackToTranscode(mode: 'full' | 'audio'): void {
    // A television is playing the file itself; what this element can or
    // cannot decode stopped being the question when the film left the page.
    if (this.closed || this.faulted || this.tv) return;
    mode = conversionForDelivery(mode, this.item.vcodec, playsHLS());
    // Audio mode may still be escalated to a full conversion if the copied
    // video turns out to be undecodable too; nothing else re-enters.
    if (this.transcoding && !(this.tcMode === 'audio' && mode === 'full')) return;
    // A full conversion is what a picture the browser cannot decode needs,
    // and the soundtrack-converted file copies that very picture through: it
    // would arrive as the same black screen, later. Stop waiting for it.
    if (mode === 'full') this.stopSoundFix();
    this.transcoding = true;
    this.tcMode = mode;
    if (mode === 'audio') {
      this.watchAudioMode();
      this.upgradeToSoundFix();
    }
    // An audio-only conversion has not proven its picture yet.
    this.decodeChecked = mode === 'full';
    const at = this.switchAt();
    void this.startTranscodeAt(at > 1 ? at : 0);
  }

  /**
   * The way out of an audio conversion that plays nothing.
   *
   * That conversion copies the picture through, so if the picture turns out
   * to be undecodable as well, playback never starts — and the decode check
   * cannot rescue it, because it runs off `timeupdate` and a stream that
   * never plays never fires one. The file just sits there.
   *
   * So after a grace period long enough for a conversion to have started and
   * a frame to have come out of it, a stream still at zero with nothing
   * decoded is escalated to a full conversion, which re-encodes the picture
   * as well.
   */
  private watchAudioMode(): void {
    window.clearTimeout(this.audioWatch);
    this.audioWatch = window.setTimeout(() => {
      if (this.closed || this.tcMode !== 'audio') return;
      const v = this.video as HTMLVideoElement & {
        getVideoPlaybackQuality?: () => { totalVideoFrames: number };
      };
      const frames = v.getVideoPlaybackQuality?.().totalVideoFrames ?? (v.videoWidth > 0 ? 1 : 0);
      if (frames === 0 && this.video.currentTime === 0) this.fallbackToTranscode('full');
    }, AUDIO_MODE_GRACE_MS);
  }

  /**
   * Move a soundtrack conversion off the pipe and onto a file of itself.
   *
   * The pipe cannot answer a range request, so a browser managing its own
   * buffer disconnects when it is full and reconnects asking for the byte it
   * wants next — and is answered from the beginning, every time. Measured on
   * a 4K release over one viewing, 963 MB crossed the link to move the stream
   * 167 MB. That waste is not a constant to be tuned away either: each
   * reconnect re-reads from zero, so it grows with the playback position and
   * is worst at the end of a film, which is exactly where giving up hurts.
   *
   * So the pipe starts playback, as it always did, and the file is made
   * behind it. Measured, the picture is copied at disk speed and the
   * soundtrack encodes at about 36x, so the file lands after roughly a
   * thirty-sixth of the film's length — within the first three per cent of
   * playback, which is the part the pipe carries cheaply. The two failure
   * modes cancel: the pipe is only asked for what it is good at.
   *
   * Nothing is lost if it never arrives. A 404 says a copy would not help
   * and the poll stops; anything else simply leaves the film playing the way
   * it plays today.
   */
  private upgradeToSoundFix(): void {
    if (this.soundFixPolling || this.closed) return;
    // Only where the pipe is what plays. Safari is given the conversion as
    // segments instead, and a segment is an ordinary file with a length and
    // ranges — so there is no re-read to save there, and changing source
    // under a film in iOS's own fullscreen would cost more than it bought.
    if (playsHLS()) return;
    const ask = (): void => {
      const item = this.item;
      const track = this.audioTrack;
      // The ask is what starts the file being made, and the server goes on
      // making it after this has been given up on — so a short wait costs
      // nothing but the retry, and holds none of the handful of connections
      // the page has for the playback that is running meanwhile.
      const ctl = new AbortController();
      this.soundFixAsk = ctl;
      const giveUp = window.setTimeout(() => ctl.abort(), SOUND_FIX_WAIT_MS);
      fetch(remuxUrl(item.id, track, 'audio'), {
        headers: { Range: 'bytes=0-0' },
        signal: ctl.signal,
      })
        .then((r) => {
          // The answer is the status; the byte asked for is not wanted, and
          // an undrained body holds a connection open for nothing.
          void r.body?.cancel();
          if (r.ok) {
            // Still the same film, and still the same soundtrack: a swipe or
            // a change of language while this was in flight makes the answer
            // about a file nobody is watching.
            if (!this.closed && this.item.id === item.id && this.audioTrack === track) {
              this.switchToSoundFix(track);
            }
            return;
          }
          // 404 is the server saying a copy would not help. Nothing else
          // will change that, so stop asking.
          if (r.status === 404) this.stopSoundFix();
        })
        .catch(() => {
          /* aborted, or the network went away: the next tick asks again */
        })
        .finally(() => {
          window.clearTimeout(giveUp);
          if (this.soundFixAsk === ctl) this.soundFixAsk = null;
        });
    };
    this.soundFixPolling = true;
    this.stopSoundFixPoll = poll(SOUND_FIX_POLL_MS, ask, true);
  }

  /** Stop waiting for the file, and drop any ask still in flight. */
  private stopSoundFix(): void {
    this.stopSoundFixPoll();
    this.soundFixPolling = false;
    this.soundFixAsk?.abort();
    this.soundFixAsk = null;
  }

  /**
   * Play the file instead of the pipe, from where the pipe had got to.
   *
   * Everything the conversion needed goes with it: its clock started at a
   * keyframe and the file's does not, so the offset is dropped and the
   * subtitles are re-pointed at their own absolute times. The watchdog goes
   * too — it exists to escalate a conversion that never produced a picture,
   * and there is no conversion left to escalate.
   */
  private switchToSoundFix(track: number): void {
    const at = this.switchAt();
    this.stopSoundFix();
    window.clearTimeout(this.audioWatch);
    this.tcGen++; // a keyframe answer still in flight is about the pipe
    this.transcoding = false;
    this.usingHLS = false;
    this.hlsFilm = false;
    this.tcOffset = 0;
    this.seekBuf.style.width = '0%';
    // A copy has now been tried, and this is it. Without saying so, a
    // picture that turned out not to decode would send the player back for
    // the plain rewrap of the same film — which is the same picture again.
    this.remuxed = true;
    // A new source is a new question about whether it decodes, held off for
    // a moment of playback like the rewrap's.
    this.startSource(remuxUrl(this.item.id, track, 'audio'), { at, track, settle: DECODE_SETTLE_S });
    this.retimeSubtitles(); // the file's clock is the film's own
  }

  /**
   * Shortly after playback starts, check that the browser actually decoded
   * something. A codec it cannot handle produces a black picture (no video
   * frames) or silence (no audio bytes) rather than an error, so this is
   * the only reliable signal.
   */
  private checkDecodes(): void {
    this.decodeChecked = true;
    const v = this.video as HTMLVideoElement & {
      getVideoPlaybackQuality?: () => { totalVideoFrames: number };
      webkitAudioDecodedByteCount?: number;
      mozHasAudio?: boolean;
    };
    // Only where the browser keeps a count for this stream: the segmented
    // path is decoded outside the page and reports none (framesReported).
    const frames = framesReported(v.getVideoPlaybackQuality?.(), this.usingHLS);
    // Nothing decoded is not one situation but two, and they want opposite
    // treatment: a picture the browser could always decode but the file
    // labels in a way it refuses needs its bytes copied, while one it cannot
    // decode at all needs every frame converted. A 404 from the rewrap says
    // it would not have helped and arrives as an error, which goes on to the
    // converter exactly as before.
    const route = pictureRoute({
      frames,
      width: v.videoWidth,
      rewrapAvailable: !this.remuxed && !this.transcoding,
      hevcDecodes: decodesHEVC((t) => this.video.canPlayType(t)),
    });
    if (route !== 'ok') {
      if (route === 'rewrap' && this.tryRemux()) return;
      this.fallbackToTranscode('full'); // also escalates from audio mode
      return;
    }
    if (this.transcoding) return; // audio already handled by this stream
    // Picture is fine. If the file is known to carry audio but none is
    // being decoded, only the soundtrack needs converting.
    if (!this.item.acodec) return;
    if (audioSilent(v)) this.fallbackToTranscode('audio');
  }

  /**
   * Convert the soundtrack because of what it is, rather than waiting to
   * hear that it is silent.
   *
   * A codec the browser cannot decode produces no error, only silence, so
   * the alternative is to play for a moment, notice nothing was decoded and
   * change source mid-playback — which is a stall a few seconds in, and a
   * jump back to the nearest keyframe.
   *
   * It also settles which soundtrack is heard. A file offering an AC3 track
   * and an AAC commentary gives Chrome one it cannot decode and one it can,
   * and it plays the commentary — reasonably enough, and not what anyone
   * wants. Converting from the track the file leads with is the whole fix.
   */
  private useKnownCodecs(): void {
    if (this.closed || this.remuxed || this.faulted) return;
    // The verdict may have arrived with the item rather than with the
    // listing: a file nobody had opened yet is probed by that very request,
    // so the first open of a damaged file learns it here, before the routes
    // below spend an ffmpeg each on it.
    if (this.sayIfDamaged()) return;
    // The index's position arrives with the item where the listing did not
    // carry it yet, and a copy is the whole answer: asked before the codec
    // questions, since tryRemux is once per file and a conversion started
    // below would refuse it.
    if (wantsFaststart(this.item, playsHLS()) && this.tryRemux()) return;
    // The order of the questions is plannedRoute's, tested. A conversion
    // already running is left alone by fallbackToTranscode, except that
    // the audio mode is escalated to the full one — which is what the
    // server's own verdict on a reordering lie, arriving after a soundtrack
    // conversion started on the codecs alone, needs.
    const route = plannedRoute(this.item, (t) => this.video.canPlayType(t));
    if (route) this.fallbackToTranscode(route);
  }

  /**
   * Ask the server for this item's metadata, which also pushes it to the
   * front of the enrichment queue. Until it answers we do not know which
   * codecs the file holds, and the silent-playback check needs that.
   */
  private async refreshItem(): Promise<void> {
    // One fetch per file, shared: load() asks, and convertForContainer asks
    // again, and whichever won used to decide whether the conversion opened
    // once or twice. Cleared in beginFile, so the next file fetches afresh.
    if (!this.refreshing) this.refreshing = this.fetchItem();
    return this.refreshing;
  }

  private async fetchItem(): Promise<void> {
    // By id, so a late answer for the film that has been stepped away from
    // does not repoint the player at it — the same guard onMediaError makes.
    const id = this.item.id;
    try {
      const fresh = await getItem(id);
      if (!this.closed && this.item.id === id) this.item = fresh;
    } catch {
      // Metadata is an optimisation here; playback carries on without it.
    }
  }

  // ---- subtitles -------------------------------------------------------

  /** Load external subtitle files and expose them through the CC button. */
  private async loadSubs(): Promise<void> {
    // By id: a listing that answers after the viewer has stepped to another
    // film must not append this film's <track>s to that one, nor mix its
    // indices with the other's id in subUrl.
    const id = this.item.id;
    let subs: Subtitle[] = [];
    try {
      subs = (await listSubs(id)).subs;
    } catch {
      return;
    }
    if (this.closed || this.item.id !== id || subs.length === 0) return;
    this.subs = subs;
    for (const s of subs) this.video.appendChild(this.subTrack(s));
    this.ccBtn.hidden = false;
    this.buildSubMenu();
    // Restore the last language chosen in this browser, if it is offered.
    const remembered = recall('media.subtitle');
    const match = subs.findIndex((s) => (s.lang || s.label) === remembered);
    if (match >= 0) {
      this.subIndex = match;
      this.applySubtitle();
    }
  }

  /**
   * Re-fetch the tracks against the current stream's clock. Cue times are
   * absolute in the file while a conversion restarts its clock at whichever
   * keyframe it opened on, so every seek changes what the cues have to be
   * rebased by.
   *
   * **Fresh tracks, not the old ones re-pointed.** A track given a new
   * address keeps its old cues until the new file has loaded — measured in
   * Chromium, the whole of that wait — and those are timed to the clock of
   * the stream that has just been replaced, so the lines from where the
   * viewer had been were shown at the start of where they went. A new
   * element starts with no cues at all, which is the honest thing to show
   * until its file arrives.
   */
  private retimeSubtitles(): void {
    const old = this.video.querySelectorAll('track');
    if (old.length === 0) return; // the listing has not arrived; it will carry this clock
    this.hideSubtitles();
    old.forEach((t) => t.remove());
    for (const s of this.subs) this.video.appendChild(this.subTrack(s));
    this.applySubtitle();
  }

  /** One subtitle as a <track>, against the current stream's clock. */
  private subTrack(s: Subtitle): HTMLTrackElement {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = s.label;
    if (s.lang) track.srclang = s.lang;
    track.src = subUrl(this.item.id, s.index, this.tcOffset);
    return track;
  }

  /**
   * Take whatever subtitle is on screen off it, now. Chromium goes on
   * painting the last cue it drew after the element's source changes —
   * through the whole of the new stream's loading, with its own list of
   * active cues already empty — and a cue the new stream draws can land on
   * top of it: after a seek into a conversion the line from where the
   * viewer had been stayed up for as long as the spinner did, and then sat
   * under the line from where they went. A track taken to disabled is taken
   * off the screen at once, which is what clears it; the choice itself is
   * kept, and put back by applySubtitle.
   */
  private hideSubtitles(): void {
    const tracks = this.video.textTracks;
    for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
  }

  /** Point the browser at the selected track (or none). */
  private applySubtitle(): void {
    // On the HLS path the *stream* draws the subtitles: the master playlist
    // carries them as renditions and the chosen one is marked DEFAULT, which
    // is what reaches the native fullscreen and an AirPlay receiver. The
    // element's textTracks then hold rendition tracks as well as our own
    // <track>s, in an order nothing here controls — so showing by index
    // would light a random one, and doubling the stream's rendering is the
    // other way to be wrong. Everything local stays disabled.
    if (this.usingHLS) {
      const tracks = this.video.textTracks;
      for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
      this.markSubMenu();
      return;
    }
    const tracks = this.video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      tracks[i].mode = i === this.subIndex ? 'showing' : 'disabled';
    }
    this.markSubMenu();
  }

  /**
   * Light the chosen entry. One place for both routes: the HLS branch used
   * to mark it with a class the stylesheet does not know, so on Safari the
   * menu showed no choice at all.
   */
  private markSubMenu(): void {
    this.ccBtn.classList.toggle('active', this.subIndex >= 0);
    for (const el of this.subMenu.querySelectorAll('[data-sub]')) {
      el.classList.toggle('on', Number((el as HTMLElement).dataset.sub) === this.subIndex);
    }
  }

  /** Fill the subtitle menu: Off, then every track found beside the video. */
  private buildSubMenu(): void {
    this.subMenu.innerHTML = [{ index: -1, label: 'Off' }, ...this.subs.map((s, i) => ({ index: i, label: s.label }))]
      .map((o) => `<button class="vo-menu-item" data-sub="${o.index}">${esc(o.label)}</button>`)
      .join('');
    for (const el of this.subMenu.querySelectorAll('[data-sub]')) {
      el.addEventListener('click', () => {
        this.selectSubtitle(Number((el as HTMLElement).dataset.sub));
        this.toggleSubMenu(false);
      });
    }
  }

  /**
   * Offer the film's other soundtracks, when it has any.
   *
   * Choosing one is not something a browser can be asked for — it picks a
   * stream itself and will not be talked out of it — so a choice is served
   * by conversion, with that stream mapped. Which means it costs what a
   * conversion costs and is worth doing only when asked for, or when the
   * viewer's own language is sitting there unplayed.
   */
  private buildAudioMenu(): void {
    const tracks = this.item.tracks ?? [];
    this.audioBtn.hidden = tracks.length < 2;
    if (tracks.length < 2) return;
    this.audioTrack = pickAudioTrack(tracks, {
      remembered: rememberedTrack(this.item.id),
      prefer: preferredLang(),
    });
    this.audioMenu.innerHTML = tracks
      .map(
        (t, i) =>
          `<button class="vo-menu-item" data-track="${t.index}">${esc(trackLabel(t, i))}</button>`,
      )
      .join('');
    for (const el of this.audioMenu.querySelectorAll('[data-track]')) {
      el.addEventListener('click', () => {
        this.selectAudio(Number((el as HTMLElement).dataset.track));
        this.toggleAudioMenu(false);
      });
    }
    this.markAudioMenu();
  }

  private markAudioMenu(): void {
    for (const el of this.audioMenu.querySelectorAll('[data-track]')) {
      el.classList.toggle('on', Number((el as HTMLElement).dataset.track) === this.audioTrack);
    }
  }

  /**
   * The bitrate ladder for this film: its own rate, and every rung that
   * would cost fewer bits (qualityChoices). A film already under the lowest
   * rung offers nothing, and the pill goes with it — a menu with one entry
   * is a button that does nothing.
   */
  private buildQualityMenu(): void {
    const rungs = qualityChoices(this.item, qualityLadder());
    this.qualityBtn.hidden = rungs.length === 0;
    if (rungs.length === 0) {
      if (chosenKbps !== 0) chosenKbps = 0;
      return;
    }
    // A rung chosen for an earlier film may not be on this one's ladder:
    // fall to the film's own rate rather than to a rung it does not offer.
    if (chosenKbps !== 0 && !rungs.some((r) => r.kbps === chosenKbps)) chosenKbps = 0;
    const entries = [0, ...rungs.map((r) => r.kbps)];
    this.qualityMenu.innerHTML = entries
      .map((k) => `<button class="vo-menu-item" data-kbps="${k}">${esc(qualityLabel(k))}</button>`)
      .join('');
    for (const el of this.qualityMenu.querySelectorAll('[data-kbps]')) {
      el.addEventListener('click', () => {
        this.selectQuality(Number((el as HTMLElement).dataset.kbps));
        this.toggleQualityMenu(false);
      });
    }
    this.markQualityMenu();
  }

  private markQualityMenu(): void {
    this.qualityBtn.textContent = qualityLabel(chosenKbps);
    for (const el of this.qualityMenu.querySelectorAll('[data-kbps]')) {
      el.classList.toggle('on', Number((el as HTMLElement).dataset.kbps) === chosenKbps);
    }
  }

  private toggleQualityMenu(show = !!this.qualityMenu.hidden): void {
    this.toggleMenu(this.qualityMenu, this.qualityBtn, show);
  }

  /**
   * Play this film at another rate, from where it has got to.
   *
   * A rung is a conversion whatever the file was — a copied picture is the
   * file's own rate, which is what was asked to be reduced — so choosing one
   * starts the full conversion, or reopens the one already running at the
   * new rate. Choosing the film's own rate again loads the film afresh and
   * lets it take whatever route it would have taken on its own.
   */
  private selectQuality(kbps: number): void {
    if (this.tv || kbps === chosenKbps) return;
    chosenKbps = kbps;
    this.markQualityMenu();
    const at = this.curT();
    if (kbps === 0) {
      this.load(this.item, at);
      return;
    }
    if (this.transcoding && this.tcMode === 'full') {
      void this.startTranscodeAt(at);
      return;
    }
    this.fallbackToTranscode('full');
  }

  /**
   * A fed conversion failed. A 503 is the file itself — the disk will not
   * hand it over — and is said as such; anything else is a stream that
   * failed, which the ordinary error path already knows what to do with.
   */
  private onFeedError(why: string, status?: number): void {
    // Said out loud, because only the browser knows: a fed conversion that
    // comes apart is picked up again below, which the viewer sees as a
    // second of spinner, and without this there is nothing anywhere saying
    // what broke — the server's log shows a response the page stopped
    // reading and nothing more.
    reportFault({
      what: 'feed',
      detail: why,
      status,
      item: this.item.id,
      at: Math.round(this.curT()),
      route: this.routeName(),
    });
    if (status === 503) {
      this.giveUp('The server cannot read this file right now');
      return;
    }
    if (status !== undefined && status >= 400) {
      this.giveUp(`The server could not convert this film (${status})`);
      return;
    }
    // No status: the feed itself came apart rather than the server refusing
    // — the fetch dropped, or the buffer would not take what it was given —
    // and that says nothing about the film. The conversion is still being
    // made and the element usually goes on playing what it already holds,
    // so it is picked up again from where the picture has got to. Reported
    // as "this format cannot be played by your browser" instead, which is
    // what happened, it was a message over a film that was still playing,
    // offering a Try again that reloaded and stopped it.
    if (this.transcoding && this.feedRetries < FEED_RETRIES) {
      this.feedRetries++;
      void this.startTranscodeAt(this.curT());
      return;
    }
    void this.onMediaError();
  }

  private toggleAudioMenu(show = !!this.audioMenu.hidden): void {
    this.toggleMenu(this.audioMenu, this.audioBtn, show);
  }

  /**
   * Open or close one of the menus. The controls are shown as well,
   * and re-armed: the menu itself is what blocks their hide while it is up.
   */
  private toggleMenu(menu: HTMLElement, button: HTMLElement, show: boolean): void {
    menu.hidden = !show;
    button.setAttribute('aria-expanded', String(show));
    if (show) this.keepMenuOnScreen(menu);
    this.showControls();
  }

  /**
   * Slide a menu back onto the screen if opening it took it off.
   *
   * Each one hangs from its own button, its right edge against the button's
   * — which is right for a button on the right of the row and wrong for one
   * on the left, where the menu then extends past the edge of the window. On
   * a phone the control row wraps, so which buttons are where depends on the
   * width: the subtitle button ended up first on the second row, and its
   * menu opened almost entirely off the left of the screen.
   *
   * Measured and shifted rather than anchored by a rule, because the rule
   * would have to know where the row happened to wrap. The transform is
   * cleared first so a menu opened twice is measured where it belongs rather
   * than where it was last pushed to.
   */
  private keepMenuOnScreen(menu: HTMLElement): void {
    menu.style.transform = '';
    const r = menu.getBoundingClientRect();
    // The visible viewport, not the layout one: after a pinch or while
    // Safari's bars slide, they differ, and this function was written for
    // exactly that device. The arithmetic is menuShift (playback.ts, tested).
    const vv = window.visualViewport;
    const viewLeft = vv?.offsetLeft ?? 0;
    const viewWidth = vv?.width ?? window.innerWidth;
    const dx = menuShift(r.left, r.right, viewLeft, viewWidth, 8);
    if (dx !== 0) menu.style.transform = `translateX(${Math.round(dx)}px)`;
  }

  /** Play this film's other soundtrack, from where it has got to. */
  private selectAudio(track: number): void {
    if (track === this.audioTrack && this.appliedTrack === track) return;
    this.audioTrack = track;
    this.markAudioMenu();
    rememberTrack(this.item.id, track, this.item.tracks ?? []);
    if (this.tv) {
      // The television is playing a file, not a stream we are making: the
      // choice is the file, so it is sent again with the other soundtrack
      // in it, from where it had got to.
      void this.startCast(this.tv.cast.renderer);
      return;
    }
    this.applyAudioChoice();
  }

  /** Cycle through the soundtracks, for the keyboard. */
  private cycleAudio(): void {
    const tracks = this.item.tracks ?? [];
    if (tracks.length < 2) return;
    const at = tracks.findIndex((t) => t.index === this.audioTrack);
    const next = (at + 1) % tracks.length;
    this.selectAudio(tracks[next]!.index);
    showToast(`Soundtrack: ${trackLabel(tracks[next]!, next)}`, 1500);
  }

  /** The track the element plays when nothing chooses: the file's own. */
  private fileDefaultTrack(): number {
    const tracks = this.item.tracks ?? [];
    return tracks.find((t) => t.default)?.index ?? tracks[0]?.index ?? 0;
  }

  /**
   * Bring what is playing to the track the viewer should hear.
   *
   * The menu marks audioTrack, so the two must not disagree — and they did:
   * the pick was computed after the conversion had already started with the
   * first track, and on a file that played natively it was never applied at
   * all, so the remembered language was shown as on while the file's default
   * played. Costs are taken in order: agreeing with the file's default is
   * free; the element's own audio tracks, where the browser exposes them
   * (Safari), are free; then the rewrap or the conversion carries it.
   */
  private applyAudioChoice(): void {
    const tracks = this.item.tracks ?? [];
    if (this.closed || this.tv || tracks.length < 2) return;
    if (!this.sourced) return; // the route that sets a source settles it
    if (this.appliedTrack === this.audioTrack) return;
    if (this.transcoding || this.remuxed) {
      // A stream made for another track — the pick landed after the
      // conversion had started. Reopen it carrying the right one.
      this.startTrack();
      return;
    }
    if (this.audioTrack === this.fileDefaultTrack()) {
      this.appliedTrack = this.audioTrack; // native playback plays this one
      return;
    }
    if (this.enableNativeTrack(this.audioTrack)) {
      this.appliedTrack = this.audioTrack;
      return;
    }
    this.startTrack();
  }

  /**
   * Switch the element's own audio track, where the browser offers that.
   * Safari does; Blink and Gecko keep the API behind flags — they return
   * undefined and the caller converts instead. The element lists tracks in
   * stream order, which is the order ffmpeg numbers them by.
   */
  private enableNativeTrack(track: number): boolean {
    type NativeAudioTracks = { length: number; [i: number]: { enabled: boolean } };
    const list = (this.video as HTMLVideoElement & { audioTracks?: NativeAudioTracks })
      .audioTracks;
    if (!list || list.length < 2 || track < 0 || track >= list.length) return false;
    for (let i = 0; i < list.length; i++) list[i]!.enabled = i === track;
    return true;
  }

  /**
   * Serve the chosen soundtrack by changing source, from where playback is.
   *
   * A browser cannot be told which stream of a source to decode, so the
   * source has to carry the right track. The rewrap goes first where the
   * wait is worth it — a lossless copy at disk speed, cached, keyed by
   * track on the server — and its 404 falls through to the converter
   * exactly as it does for containers, which re-encodes only the sound
   * wherever the picture is one the browser decodes.
   */
  private startTrack(): void {
    if (this.transcoding) {
      this.transcoding = false; // reopening with another track, not escalating
      this.fallbackToTranscode(this.tcMode);
      return;
    }
    // The rewrap is keyed by track, so another choice is a fresh ask: the
    // once-per-file latch is about failures, not about this.
    this.remuxed = false;
    // A file this browser already opens needs nothing moved: the same streams
    // with one soundtrack in them is a copy, in the container they came in.
    // That matters most for exactly the files that carry a choice worth
    // making — a video shipping automatic dubs is Matroska holding one Opus
    // track per language, and converting one of them would be a generational
    // loss on a soundtrack that was already what the browser wanted.
    const copy = this.opensDirectly(this.item) ? 'track' : undefined;
    if ((copy || rewrapWorthTheWait(this.item.size, playsHLS())) && this.tryRemux(copy)) return;
    this.fallbackToTranscode(this.trackMode());
  }

  /**
   * How much has to be converted to change the soundtrack. The file is
   * playing, so the picture is proven whatever it is called — an unknown
   * codec gets the copy, backed by the audio-mode watchdog if nothing comes
   * out of it after all.
   */
  private trackMode(): 'full' | 'audio' {
    return convertMode(this.item.vcodec, (t) => this.video.canPlayType(t), true, this.item.reencode);
  }

  private toggleSubMenu(show = !!this.subMenu.hidden): void {
    this.toggleMenu(this.subMenu, this.ccBtn, show);
  }

  private selectSubtitle(index: number): void {
    this.subIndex = index >= 0 && index < this.subs.length ? index : -1;
    if (this.tv) {
      // A television draws one subtitle out of the file it was handed and
      // has no menu to change it, so the choice is re-sent as a new handover,
      // the way a soundtrack change is. Touching tcOffset/usingHLS here
      // instead left a bogus offset that curT() used after the cast ended.
      this.markSubMenu();
      void this.startCast(this.tv.cast.renderer);
    } else {
      this.applySubtitle();
      // The choice lives in the playlist on this path, so changing it means
      // reopening the stream where it is — the same cost a soundtrack change
      // pays there, and rare enough to pay it.
      if (this.usingHLS) void this.startTranscodeAt(this.switchAt());
    }
    const chosen = this.subs[this.subIndex];
    if (chosen) {
      remember('media.subtitle', chosen.lang || chosen.label);
      this.flash(icons.cc);
      showToast(`Subtitles: ${chosen.label}`, 1500);
    } else {
      forget('media.subtitle');
      showToast('Subtitles off', 1500);
    }
  }

  /** Cycle Off → first → … → last → Off, for the keyboard. */
  private cycleSubtitle(): void {
    if (this.subs.length === 0) return;
    this.selectSubtitle(this.subIndex + 1 >= this.subs.length ? -1 : this.subIndex + 1);
  }

  constructor(private item: Item, private opts: VideoOpts) {
    holdThumbs(); // the grid is covered: give playback every connection
    this.root = document.createElement('div');
    this.root.className = 'overlay video-overlay';
    this.root.innerHTML = `
      <video playsinline preload="auto" x-webkit-airplay="allow"></video>
      <img class="vo-poster" data-poster alt="" aria-hidden="true">
      <div class="vo-on-tv" data-ontv hidden aria-live="polite"></div>
      <div class="vo-fault" data-fault hidden aria-live="polite"></div>
      <button class="vo-skip" data-skip hidden>Skip intro</button>
      <div class="vo-prep" data-prep hidden aria-live="polite"><span data-prepmsg></span></div>
      <div class="vo-help" data-help hidden role="dialog" aria-label="Keys"></div>
      <div class="vo-slides" data-slides aria-hidden="true">
        <canvas class="vo-slide" data-cur></canvas>
        <img class="vo-slide vo-slide-prev" data-prev alt="">
        <img class="vo-slide vo-slide-next" data-next alt="">
      </div>
      <div class="vo-spinner"><div class="spinner"></div></div>
      <div class="vo-center" aria-hidden="true"></div>
      <div class="vo-top vo-fade">
        <div class="vo-title"></div>
        <a class="icon-btn" data-dl download title="Download">${icons.download}</a>
        <button class="icon-btn" data-delete aria-label="Delete this file from the disk" title="Delete…" hidden>${icons.trash}</button>
        <button class="icon-btn" data-close aria-label="Close (Esc)">${icons.close}</button>
      </div>
      <div class="vo-controls vo-fade">
        <div class="seek" role="slider" aria-label="Seek" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" tabindex="0">
          <div class="seek-track"></div>
          <div class="seek-buf"></div>
          <div class="seek-fill"><div class="seek-dot"></div></div>
          <div class="seek-preview" aria-hidden="true" hidden>
            <div class="seek-preview-frame"><img alt="" draggable="false"></div>
            <span class="seek-preview-time"></span>
          </div>
        </div>
        <div class="vo-row">
          <button class="icon-btn" data-play aria-label="Play/Pause (Space)">${icons.play}</button>
          <button class="icon-btn" data-back aria-label="Back 10 seconds">${icons.back10}</button>
          <button class="icon-btn" data-fwd aria-label="Forward 10 seconds">${icons.fwd10}</button>
          <div class="vol-group">
            <button class="icon-btn" data-mute aria-label="Mute (M)">${icons.volume}</button>
            <input class="vol" data-vol type="range" min="0" max="1" step="0.02" value="1" aria-label="Volume">
          </div>
          <span class="vo-time">0:00 / 0:00</span>
          <div class="vo-menu-wrap">
            <button class="txt-btn" data-quality aria-label="Bitrate" aria-haspopup="menu" aria-expanded="false" title="Bitrate: lower it on a slow connection">Original</button>
            <div class="vo-menu" data-qualitymenu role="menu" hidden></div>
          </div>
          <span class="vo-spacer"></span>
          <button class="txt-btn" data-rate aria-label="Playback speed" title="Playback speed">1×</button>
          <div class="vo-menu-wrap">
            <button class="icon-btn" data-airplay aria-label="Play on a TV" aria-haspopup="menu" aria-expanded="false" hidden>${icons.airplay}</button>
            <div class="vo-menu" data-castmenu role="menu" hidden></div>
          </div>
          <div class="vo-menu-wrap">
            <button class="icon-btn" data-audio aria-label="Soundtrack" aria-haspopup="menu" aria-expanded="false" hidden>${icons.volume}</button>
            <div class="vo-menu" data-audiomenu role="menu" hidden></div>
          </div>
          <div class="vo-menu-wrap">
            <button class="icon-btn" data-cc aria-label="Subtitles (C)" aria-haspopup="menu" aria-expanded="false" hidden>${icons.cc}</button>
            <div class="vo-menu" data-ccmenu role="menu" hidden></div>
          </div>
          <button class="icon-btn" data-share aria-label="Copy a link to this film">${icons.link}</button>
          <button class="icon-btn" data-viz aria-label="Spectrum">${icons.grid}</button>
          <div class="vo-menu-wrap">
            <button class="icon-btn" data-shape aria-label="Picture shape" title="Picture shape" aria-haspopup="menu" aria-expanded="false">${icons.shape}</button>
            <div class="vo-menu" data-shapemenu role="menu" hidden></div>
          </div>
          <button class="icon-btn" data-crop aria-label="Trim the file's black borders" hidden>${icons.crop}</button>
          <button class="icon-btn vo-rotate" data-rotate aria-label="Rotate (R)">${icons.rotateCw}</button>
          <button class="icon-btn vo-pip" data-pip aria-label="Picture in picture">${icons.pip}</button>
          <button class="icon-btn" data-fs aria-label="Fullscreen (F)">${icons.maximize}</button>
        </div>
      </div>`;

    this.vizBtn = this.q('[data-viz]');
    this.spectrum = new SpectrumPanel(this.vizBtn, 'vo-viz');
    // Inside the control furniture, not floating over the picture: it then
    // fades with the controls, and sits exactly above them however many rows
    // they have wrapped onto — a fixed offset from the bottom collides with
    // the second row at precisely the width that has least room to spare.
    this.q('.vo-controls').prepend(this.spectrum.el);
    // The moment it is measured, so a later film is not offered a control this
    // browser cannot honour.
    this.spectrum.viz.onDeaf = () => {
      videoAudioIsReadable = false;
    };

    this.video = this.q('video');
    this.seekEl = this.q('.seek');
    this.seekFill = this.q('.seek-fill');
    this.seekBuf = this.q('.seek-buf');
    this.previewEl = this.q('.seek-preview');
    this.previewFrame = this.q('.seek-preview-frame');
    this.previewImg = this.q('.seek-preview img');
    this.previewTime = this.q('.seek-preview-time');
    this.frames = new SeekFrames({
      fetch: async (ms, signal) => {
        const it = this.item;
        const res = await fetch(frameUrl(it.id, ms, this.previewGeom?.frameW ?? 320, it.mtime), { signal });
        return res.ok ? res.blob() : null;
      },
      show: (url, _exact, ms) => this.showFrame(url, ms),
      waiting: () => {},
    });
    this.timeEl = this.q('.vo-time');
    this.playBtn = this.q('[data-play]');
    this.muteBtn = this.q('[data-mute]');
    this.volSlider = this.q('[data-vol]');
    this.rateBtn = this.q('[data-rate]');
    this.qualityBtn = this.q('[data-quality]');
    this.qualityMenu = this.q('[data-qualitymenu]');
    this.qualityBtn.addEventListener('click', () => this.toggleQualityMenu());
    this.ccBtn = this.q('[data-cc]');
    this.subMenu = this.q('[data-ccmenu]');
    this.cropBtn = this.q('[data-crop]');
    this.shapeBtn = this.q('[data-shape]');
    this.shapeMenu = this.q('[data-shapemenu]');
    this.shapeBtn.addEventListener('click', () => this.toggleShapeMenu());
    this.airplayBtn = this.q('[data-airplay]');
    this.castMenu = this.q('[data-castmenu]');
    this.onTv = this.q('[data-ontv]');
    this.faultEl = this.q('[data-fault]');
    this.audioBtn = this.q('[data-audio]');
    this.audioMenu = this.q('[data-audiomenu]');
    this.menus = [
      { el: this.qualityMenu, button: this.qualityBtn },
      { el: this.subMenu, button: this.ccBtn },
      { el: this.audioMenu, button: this.audioBtn },
      { el: this.castMenu, button: this.airplayBtn },
      { el: this.shapeMenu, button: this.shapeBtn },
    ];
    this.skipBtn = this.q('[data-skip]');
    this.skipBtn.addEventListener('click', () => void this.applySkip(this.offer, 'button'));
    this.helpEl = this.q('[data-help]');
    this.helpEl.innerHTML = `<table>${PLAYER_KEYS.map(
      (k) => `<tr><td>${k.keys.map((key) => `<kbd>${esc(key)}</kbd>`).join(' ')}</td><td>${esc(k.does)}</td></tr>`,
    ).join('')}</table>`;
    this.fsBtn = this.q('[data-fs]');
    this.centerFlash = this.q('.vo-center');
    this.titleEl = this.q('.vo-title');
    this.dlLink = this.q('[data-dl]');
    // Deleting the file being watched, where this page may delete at all.
    const del = this.q<HTMLButtonElement>('[data-delete]');
    del.hidden = !canDelete();
    del.addEventListener('click', () => void this.deleteCurrent());
    this.poster = this.q('[data-poster]');
    this.prep = this.q('[data-prep]');
    this.prepMsg = this.q('[data-prepmsg]');
    this.slideCur = this.q('[data-cur]');
    this.syncCastControls();

    document.getElementById('overlays')!.appendChild(this.root);
    document.body.classList.add('viewing');
    holdScroll();
    this.releaseFocus = modalFocus(this.root, 'Video player');
    // The keys belong to what is in front, which is now this. Prev and next
    // are deliberately not taken: a film is not a track list, and a key that
    // skipped to another film would be a surprise nobody asked for.
    // Whatever is playing the film is what they drive: a set holding it
    // answers the keys the same way the buttons do, and the element stays
    // paused and empty rather than starting a second showing in the room.
    this.releaseKeys = claimMediaKeys({
      play: () => {
        if (this.tv) this.tv.play();
        else void this.video.play().catch(() => {});
      },
      pause: () => (this.tv ? this.tv.pause() : this.video.pause()),
      stop: () => (this.tv ? this.tv.pause() : this.video.pause()),
    });
    this.bind();

    const saved = Number(recall('media.videoVolume') ?? '1');
    this.video.volume = Number.isFinite(saved) ? clamp(saved, 0, 1) : 1;
    this.volSlider.value = String(this.video.volume);

    this.navIndex = opts.nav?.index ?? -1;
    this.load(item);
    this.scheduleHide();
    requestAnimationFrame(() => this.root.classList.add('open'));
  }

  /**
   * Point the player at an item — the one it opened on, or a neighbour it
   * has stepped to.
   *
   * Everything the previous file established belongs to that file and is
   * cleared here: the conversion it turned out to need, the subtitle tracks
   * found beside it, a rotation applied to sideways footage. Volume, speed
   * and the chosen subtitle language are the viewer's rather than the
   * file's, so they carry over.
   */
  private load(item: Item, at?: number): void {
    this.beginFile(item, at);

    // A file a probe has read and found is not media at all — truncated, or
    // a container nothing can parse — is said so at once. The alternative
    // is what it used to do: open it, fail, ask for a lossless copy, fail,
    // start a segmented conversion, fail, fall back to the pipe, fail, and
    // then tell the viewer their browser cannot play the format — three
    // ffmpeg runs over a file that has no index, ending in a sentence that
    // blames the wrong thing. Measured on an 894 MB download whose data
    // stops half way and whose index never arrived.
    if (this.sayIfDamaged()) return;

    // The browser has already said it cannot open this container, so handing
    // it the file anyway is not a cheap thing that fails fast: measured,
    // Safari pulled 664 MiB of one film over 68 s — and 7.6 GiB across the
    // attempts — hunting for something it could play before giving up and
    // letting the fallback run. Start where it was going to end up.
    const direct = this.opensDirectly(item);
    if (direct) {
      // What is already known about the file is asked **before** the element
      // is handed it: a picture this browser has no decoder for, a
      // soundtrack it cannot decode, a stream the server has judged
      // unplayable as it stands, or an index sitting behind the data. Asked
      // afterwards — which is where this used to be — the film began
      // playing natively and was taken away a second or two later, and the
      // viewer saw a stall a moment after pressing play. It is asked again
      // when /api/item answers, for a film nothing had judged yet.
      this.useKnownCodecs();
      if (!this.faulted && !this.transcoding && !this.remuxed) {
        // Half a second of playback from where it actually starts, not
        // from zero, which a resume is already past.
        this.startSource(streamUrl(item.id), { at: this.startAt, settle: 0.5 });
      }
      if (this.startAt > 0) showToast(`Resuming at ${formatDuration(this.startAt)}`);
    } else {
      void this.convertDirectly();
    }
    // What the file *carries* is the same question either way, and both
    // menus used to be built only on the direct route: a film whose
    // container the browser will not open — which is most of what gets
    // converted — offered neither its six soundtracks nor its twelve
    // subtitle tracks, because the branch above returned before this.
    void this.loadSubs();
    void this.loadMarks();
    void this.refreshItem().then(() => {
      // The soundtracks come out of the probe the metadata request runs, so
      // this is the first moment a first open has a menu to build — and the
      // pick has to land before the codec check that may act on it. On the
      // converted route the conversion is already running by now, so the
      // pick is applied to it: a choice that differs from what it carries
      // costs a reopen, which is what choosing a soundtrack costs anyway.
      this.buildAudioMenu();
      this.buildQualityMenu();
      if (direct) this.useKnownCodecs();
      this.applyAudioChoice();
    });
    // The readout is reset by hand rather than through onTime, whose decode
    // check keys off currentTime — which a resume has already moved. Called
    // here it would report no decoded frames before there had been a chance
    // to decode any, and convert a file that plays perfectly well. The real
    // check runs from timeupdate, which means playback has begun.
    this.timeEl.textContent = '0:00 / 0:00';
    this.seekFill.style.width = '0%';
    this.showControls();
  }

  /**
   * Everything that belongs to one file, cleared or restored for the next:
   * the conversion it needed, its subtitle tracks, its resume point, its
   * rotation. Shared by load, which then hands the element a source, and
   * by castItem, which hands the file to a television instead — the two
   * used to differ in nothing but that, and a reset spelled out twice is
   * one that drifts. Volume, speed and the remembered languages are the
   * viewer's and are not touched.
   */
  private beginFile(item: Item, at?: number): void {
    this.feed?.stop();
    this.feed = null;
    // The last film's frames are not this one's.
    this.hidePreview();
    this.frames.reset();
    this.item = item;
    this.resume = this.opts.resumeFor?.(item.id);
    this.lastSaved = -1;

    // A new file is always tried directly first; only its own failures put
    // it back through the server. The generation bump drops a keyframe
    // answer still in flight for the file being left behind.
    this.tcGen++;
    this.remuxed = false;
    this.refreshing = null; // the next file's metadata is a fresh fetch
    this.stopCount();
    this.stopSoundFix();
    this.transcoding = false;
    this.usingHLS = false;
    this.hlsFilm = false;
    this.hlsFailed = false;
    this.tcMode = 'full';
    this.tcOffset = 0;
    this.decodeChecked = false;
    this.checkAt = 0.5;
    this.lastTick = -1;
    this.feedRetries = 0;
    window.clearTimeout(this.audioWatch);
    this.sourced = false;
    this.readChecked = false;
    this.faulted = false;
    this.faultEl.hidden = true;
    this.played = false;
    this.playFrom = -1;
    // at is where a television had got to when the film was taken back off
    // it; otherwise this file's own resume point.
    this.startAt = at ?? resumeStart(this.resume, item.duration);
    this.marks = null;
    this.offer = null;
    this.skipBtn.hidden = true;
    this.skipIntroOnArrival = this.arrivedFromCredits;
    this.arrivedFromCredits = false;

    // Off the screen first: a track removed while showing can leave its last
    // cue painted over the next file for as long as that file takes to load.
    this.hideSubtitles();
    for (const track of this.video.querySelectorAll('track')) track.remove();
    this.subs = [];
    this.subIndex = -1;
    this.ccBtn.hidden = true;
    this.ccBtn.classList.remove('active');
    this.audioMenu.hidden = true;
    this.audioBtn.hidden = true;
    this.audioTrack = 0;
    this.appliedTrack = null;
    // The pick has to exist before any route starts a stream, or the stream
    // carries the first track while the menu marks the remembered one. The
    // tracks may already be here from the listing; refreshItem below covers
    // a first open, whose probe is what discovers them.
    this.buildAudioMenu();
    this.buildQualityMenu();
    this.subMenu.hidden = true;
    this.subMenu.innerHTML = '';
    this.ccBtn.setAttribute('aria-expanded', 'false');

    void this.findReceivers();

    this.hidePrep();
    // As the owner last left this file, not as the last file was left.
    this.rotation = ((item.rotation ?? 0) % 4) * 90;
    this.aspect = shapeRatio(item.aspect) > 0 ? (item.aspect ?? '') : '';
    this.shapeMenu.hidden = true;
    this.shapeBtn.setAttribute('aria-expanded', 'false');
    this.shapeBtn.classList.toggle('active', this.aspect !== '');
    this.crop = null;
    this.cropping = !item.nocrop;
    this.cropBtn.hidden = true;
    this.applyPicture();
    void this.findBorders(item);

    this.titleEl.textContent = item.name;
    playingVideo(item.name);
    this.titleEl.title = item.path;
    this.dlLink.href = streamUrl(item.id, true);
    // Cover the picture until the new file renders. The element goes black
    // the moment its source changes and stays black until the first frame is
    // decoded, which on a large file over a slow disk is a second or more of
    // nothing where the previous picture used to be.
    this.showPoster(item);
    this.seekBuf.style.width = '0%';

  }

  /**
   * Count out the wait before a television is handed the film.
   *
   * What the set is given may have to be made first — a copy carrying the
   * one soundtrack that was chosen, or the chosen subtitle read out of the
   * file, either a minute or two for a large release — and until it exists
   * there is nothing to hand over. A label saying only "Opening" for the
   * whole of it is indistinguishable from a set that is not answering.
   *
   * The same progress the player's own waits read, asked for on the cast's
   * behalf so a subtitle read is reported as itself.
   * Returns the way to stop it, which the caller does the moment the set has
   * the URL: a tick still in flight then has to be dropped, or it would put
   * a stale percentage back over the word the label has moved on to.
   */
  private countCastPreparation(name: string): () => void {
    let done = false;
    const stop = poll(800, () => {
      void convertProgress(this.item.id, true)
        .then((p) => {
          if (done || this.closed || !p.active) return;
          // A subtitle inside the file is read out before the set is given
          // anything, and for a large film that is the wait: say so, or a
          // minute of "Opening" reads as a set that is not answering.
          this.onTv.textContent =
            p.kind === 'subtitles'
              ? `Reading the subtitles for ${name}… ${p.percent}%`
              : `Opening on ${name}… ${p.percent}%`;
        })
        .catch(() => {});
    });
    return () => {
      done = true;
      stop();
    };
  }

  /**
   * Say how a wait is going, while there is one.
   *
   * Only the rewrap has one: it writes a whole file before a single byte is
   * playable, which for a film is seconds to tens of seconds of nothing. The
   * segmented conversion starts after its first segment and then runs on
   * ahead of the viewer — there is nothing to wait for and nothing to report,
   * and a badge over a playing picture is just something in the way.
   *
   * Polled rather than pushed: a number that matters for a few seconds and
   * only while somebody is waiting on it is not worth a second event stream.
   */
  private watchConversion(): void {
    this.stopPrep();
    const gen = ++this.prepGen;
    const tick = async (): Promise<void> => {
      if (this.closed || gen !== this.prepGen) return;
      let active = false;
      let text = '';
      try {
        const p = await convertProgress(this.item.id);
        active = p.active;
        text = p.kind === 'rewrap' ? `Preparing this file… ${p.percent}%` : `Converting… ${p.percent}%`;
      } catch {
        active = false;
      }
      // Checked again after the await: hidePrep may have run while this was
      // in flight, and a late answer that put the badge back would leave it
      // there for good — there is no further tick to take it away.
      if (this.closed || gen !== this.prepGen) return;
      // Whatever the server is still doing, a viewer with a picture is not
      // waiting for it.
      if (!active || this.playable()) {
        this.hidePrep();
        return;
      }
      this.prep.hidden = false;
      this.prepMsg.textContent = text;
    };
    this.stopPrep = poll(800, () => void tick(), true);
  }

  /** Whether there is something on screen to watch. */
  private playable(): boolean {
    return this.video.readyState >= 2 /* HAVE_CURRENT_DATA */ || !this.video.paused;
  }

  /**
   * The element could not play what it was given.
   *
   * Before any of the ways round a format the browser refuses, the file
   * itself is asked for — once per file, one byte of it — because none of
   * those ways helps a file the disk will not hand over: every one fails at
   * the same open, and the ten seconds they took to fail one after another
   * ended in blaming the format. Measured on a mount that had shut itself
   * down: stream 404, rewrap 404, segments 503, the pipe twice with nothing
   * in it, and then "this format cannot be played" over an ordinary MP4.
   */
  private async onMediaError(): Promise<void> {
    this.root.classList.remove('buffering');
    // A television holds the film; the element is paused and empty. A late
    // error from the source it was left with must not start a rewrap over
    // the set, nor give up on a format the set is playing perfectly well.
    if (this.faulted || this.tv) return;
    // What the element said, before anything is done about it: the codes
    // tell a network failure from a decode failure from a source the
    // browser refused, which is the distinction every route below turns on
    // and which nothing outside the browser can see.
    reportFault({
      what: 'element',
      detail: mediaErrorText(this.video.error),
      item: this.item.id,
      at: Math.round(this.curT()),
      route: this.routeName(),
    });
    if (!this.readChecked) {
      this.readChecked = true;
      // By id, not by object: refreshItem replaces the item for the same
      // film when /api/item answers, and that answer raced this one — three
      // times out of four it landed first, and the fault was dropped as if
      // the viewer had moved on to another film.
      const id = this.item.id;
      const fault = await this.fileFault();
      if (this.closed || this.item.id !== id) return;
      if (fault) {
        this.giveUp(fault);
        return;
      }
    }
    // A container the browser will not open is not the same thing as a
    // codec it cannot decode: try moving the streams before re-encoding
    // them. The server declines with a 404 where that would not help,
    // which arrives here as another error and goes on to the converter.
    if (this.tryRemux()) return;
    if (!this.transcoding) {
      // Container or codec the browser rejects outright. Which of the two
      // it is decides how much has to be converted, and nothing was
      // decoded here to tell them apart — so the file's own codecs do.
      void this.convertForContainer();
      return;
    }
    if (this.transcoding && this.tcMode === 'audio') {
      // A soundtrack-only conversion copies the picture straight through, so
      // an error here is about the picture and says nothing about how it was
      // delivered: a 4K release in a colour format this browser has no
      // decoder for fails exactly this way. Re-encode it rather than
      // blaming the delivery — which is what happened, and it cost the film
      // the only delivery this browser had.
      this.fallbackToTranscode('full');
      return;
    }
    if (this.usingHLS) {
      // It said it could play this and could not. The pipe is what every
      // other browser uses and it needs nothing of the sort.
      this.hlsFailed = true;
      this.usingHLS = false;
      // On the film's clock the element's time is the film's; on the
      // session's it is what the stream began at, wherever it had got to.
      const at = this.hlsFilm ? this.video.currentTime : this.tcOffset;
      this.hlsFilm = false;
      void this.startTranscodeAt(at);
      return;
    }
    this.giveUp('This format cannot be played by your browser');
  }

  /**
   * Ask the stream endpoint for one byte of the file and read the answer
   * (readFault, tested). A network that went away says nothing about the
   * file, so the ordinary route carries on.
   */
  private async fileFault(): Promise<string | null> {
    try {
      const res = await fetch(streamUrl(this.item.id), { headers: { Range: 'bytes=0-0' } });
      // The reason rides in the body of a refusal; a byte of the film is
      // not wanted, and an undrained body holds a connection for nothing.
      const body = res.ok ? '' : await res.text().catch(() => '');
      if (res.ok) void res.body?.cancel();
      return readFault(res.status, body);
    } catch {
      return null;
    }
  }

  /**
   * Stop trying. Whatever was in flight for this file — the soundtrack
   * poll, the audio-mode watchdog, the progress badge — is dropped, and the
   * reason stays on screen for as long as the file does: a toast that
   * vanishes leaves a spinner that says nothing.
   */
  private giveUp(reason: string): void {
    // What the viewer is being told, told to the log as well: this is the
    // end of every route the player has, and the server's own log shows
    // only the requests that led here.
    reportFault({
      what: 'playback',
      detail: reason,
      item: this.item.id,
      at: Math.round(this.curT()),
      route: this.routeName(),
    });
    this.faulted = true;
    this.stopSoundFix();
    window.clearTimeout(this.audioWatch);
    this.hidePrep();
    // With a way back: a disk that stopped answering usually comes back,
    // and until this the film could only be tried again by closing the
    // player and reopening it.
    this.faultEl.innerHTML = `${esc(reason)} <button type="button" class="vo-retry" data-retry>Try again</button>`;
    this.faultEl.hidden = false;
    this.showControls();
  }

  /** Which delivery is playing, for a fault report to name. */
  private routeName(): string {
    if (this.tv) return 'television';
    if (this.usingHLS) return 'segments';
    if (this.transcoding) return `pipe/${this.tcMode}`;
    if (this.remuxed) return 'rewrap';
    return 'file';
  }

  /** Take the fault down: whatever it said, it is not what is happening. */
  private clearFault(): void {
    this.faulted = false;
    this.faultEl.hidden = true;
    this.faultEl.textContent = '';
  }

  /**
   * Say so, and stop, where a probe has read this file and found it is not
   * media at all — truncated, or a container nothing can parse. The
   * alternative is what it used to do: open it, fail, ask for a lossless
   * copy, fail, start a segmented conversion, fail, fall back to the pipe,
   * fail, and then tell the viewer their browser cannot play the format —
   * three ffmpeg runs over a file that has no index, ending in a sentence
   * that blames the wrong thing. Measured on an 894 MB download whose data
   * stops two thirds of the way through and whose index never arrived.
   */
  private sayIfDamaged(): boolean {
    if (!this.item.unreadable) return false;
    this.giveUp('This file is damaged or incomplete');
    return true;
  }

  /** Try the file again from the start of its route, as if freshly opened. */
  private retry(): void {
    if (this.closed) return;
    // Asked afresh, not decided again on the copy in hand. A disk that
    // stopped answering comes back without anything about the item
    // changing, so the old copy is fine for that — but a file that was
    // damaged or incomplete is marked as such on the item, and the mark
    // goes only when the file itself changes. Pressing this after a
    // download finished would otherwise give the same answer for ever.
    // A film that is playing needs nothing reloaded: the fault is the thing
    // that is wrong, and reloading would stop what is working.
    if (!this.video.paused && this.video.currentTime > 0) {
      this.clearFault();
      return;
    }
    const id = this.item.id;
    this.refreshing = null;
    void this.refreshItem().then(() => {
      if (!this.closed && this.item.id === id) this.load(this.item);
    });
  }

  private hidePrep(): void {
    // The generation bump is what stops a tick already in flight from
    // putting the badge back after this.
    this.prepGen++;
    this.stopPrep();
    this.prep.hidden = true;
  }

  /**
   * Show the item's thumbnail over the picture until the video renders —
   * turned as that item is, which during a swipe is the neighbour arriving
   * rather than the film being left.
   */
  private showPoster(item: Item): void {
    this.place(this.poster, ((item.rotation ?? 0) % 4) * 90, shapeRatio(item.aspect));
    this.poster.src = previewUrl(item.id, item.mtime);
    this.root.classList.add('posted');
  }

  private hidePoster(): void {
    this.root.classList.remove('posted');
  }

  /**
   * Draw what is on screen into the drag layer.
   *
   * The element is same-origin whichever route is playing it — the file, the
   * rewrap or the conversion — so this is allowed; a frame that cannot be
   * read leaves the layer as it was and the drag simply starts from black,
   * which is what it used to do all the time.
   */
  private captureFrame(): boolean {
    if (!this.opts.nav?.src) return false; // nothing to step through
    const v = this.video;
    const h = v.videoHeight;
    // At the shape the owner gave the picture, where they gave it one: the
    // layer is the picture as it was on screen.
    const shape = shapeRatio(this.aspect);
    const w = shape > 0 ? Math.round(h * shape) : v.videoWidth;
    if (!w || !h) return true;
    const c = this.slideCur;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    try {
      c.getContext('2d')?.drawImage(v, 0, 0, w, h);
    } catch {
      // Nothing to show from this file; the layer keeps whatever it had.
    }
    return true;
  }

  /**
   * Move to the neighbouring video in the listing, reporting whether there
   * was one. Items of other kinds in between are passed over: this viewer
   * has nothing to show for a picture or a track.
   */
  /**
   * Delete the file being watched, once the owner has seen what goes and
   * said so — and go on to the next, or close where there is none: the file
   * on screen is no longer on the disk.
   */
  private async deleteCurrent(): Promise<void> {
    const it = this.item;
    const done = await deleteWithConfirmation({ kind: 'item', id: it.id });
    if (!done || done.files + done.folders === 0 || this.closed || this.item.id !== it.id) return;
    const moved = await this.step(1);
    if (!moved && !this.closed) this.close();
  }

  private async step(dir: 1 | -1, o: { pastCredits?: boolean; onward?: boolean } = {}): Promise<boolean> {
    const src = this.opts.nav?.src;
    if (!src) return false;
    const gen = ++this.stepGen;
    // Going on by itself — the file ended, here or on the set, or its
    // credits were skipped — passes over a file already known to be damaged
    // (`damaged`); a swipe lands wherever it is pointed.
    const onward = o.onward || o.pastCredits;
    const found = await findKind(src, this.navIndex + dir, dir, 'video', onward ? damaged : undefined);
    // A second swipe while the first was still searching wins.
    if (!found || this.closed || gen !== this.stepGen) return false;
    let at: number | undefined;
    if (o.pastCredits) {
      // Skipping this episode's credits means the next one begins past
      // its own intro (startAfterIntro): its marks are fetched before it
      // is opened, so it starts there rather than starting and jumping.
      const marks = await this.marksFor(found.item.id);
      if (this.closed || gen !== this.stepGen) return false;
      at = startAfterIntro(marks, resumeStart(this.opts.resumeFor?.(found.item.id), found.item.duration));
      this.arrivedFromCredits = true;
    }
    this.goTo(found.item, found.index, { at, done: o.pastCredits });
    this.flash(dir > 0 ? icons.next : icons.prev);
    return true;
  }

  /**
   * Open a neighbour that has already been found — here, or on the
   * television that is playing this, which is then handed the next file
   * as it would be handed this one.
   */
  private goTo(item: Item, index: number, o: { at?: number; done?: boolean } = {}): void {
    if (this.closed) return;
    // The file being left, at where it was left — or as finished, where its
    // credits were skipped: a record at the credits would resume there and
    // count the episode as unwatched.
    if (o.done) this.persistDone();
    else this.persist(true);
    this.navIndex = index;
    if (this.tv) void this.castItem(item, o.at);
    else this.load(item, o.at);
  }

  /**
   * The season rolls on where a television is playing it, as it does here.
   * The per-file state is reset exactly as load resets it — the soundtrack
   * picked by the remembered language, the subtitle by the remembered
   * language — and then, instead of the element being given a source, the
   * set is given the file, from the file's own resume point. The poll
   * stands down meanwhile: the set reports the last film stopped until it
   * has the next, and that report must not read as a second ending.
   */
  private async castItem(item: Item, at?: number): Promise<void> {
    const tv = this.tv;
    if (!tv || this.closed) return;
    tv.stop();
    this.beginFile(item, at);
    void this.loadMarks();
    // The readout shows the film that is coming, from its own resume point,
    // while what to send with it is fetched; startCast picks it up from here.
    tv.pos = this.startAt;
    tv.dur = (item.duration ?? 0) / 1000;
    this.showPoster(item);
    this.onTv.textContent = `Opening on ${tv.cast.renderer.name}…`;
    const gen = ++this.stepGen;
    // The soundtracks come from the probe the item request runs, and the
    // subtitles from their own listing; both have to be in hand before the
    // set is told which of them to play.
    await this.refreshItem();
    if (this.closed || gen !== this.stepGen || this.tv !== tv) return;
    this.buildAudioMenu();
    this.buildQualityMenu();
    await this.loadSubs();
    if (this.closed || gen !== this.stepGen || this.tv !== tv) return;
    await this.startCast(tv.cast.renderer);
  }

  /** The film ended on the set: the next episode, or nothing more to do. */
  private async rollOnSet(): Promise<void> {
    const moved = await this.step(1, { onward: true });
    if (!moved && this.tv && !this.closed) {
      this.endCast(false);
      this.flash(icons.restart);
    }
  }

  private q<T extends HTMLElement = HTMLElement>(sel: string): T {
    return this.root.querySelector(sel) as T;
  }

  // ---- wiring ----------------------------------------------------------

  private bind(): void {
    const v = this.video;
    v.addEventListener('play', this.onPlayState);
    v.addEventListener('pause', this.onPlayState);
    v.addEventListener('timeupdate', this.onTime);
    v.addEventListener('durationchange', this.onTime);
    v.addEventListener('progress', this.onProgress);
    v.addEventListener('waiting', () => this.root.classList.add('buffering'));
    v.addEventListener('playing', () => {
      this.root.classList.remove('buffering');
      this.hidePoster();
      this.hidePrep();
    });
    v.addEventListener('canplay', () => this.root.classList.remove('buffering'));
    // The first decoded frame is the moment there is something behind the
    // still worth showing; waiting for 'playing' alone would keep it up
    // through a file that opens paused.
    v.addEventListener('loadeddata', () => this.hidePoster());
    // The display size arrives with the metadata, and the trim depends on
    // it: until then a stretched picture is measured in the wrong units.
    v.addEventListener('loadedmetadata', () => {
      if (this.crop) this.cropBtn.hidden = this.cropScaleNow(this.crop) === 1;
      this.applyPicture();
      // The element's own audio tracks exist from here, so this is the
      // first moment a remembered language can be switched to for free.
      this.applyAudioChoice();
    });
    v.addEventListener('ended', this.onEnded);
    v.addEventListener('error', () => void this.onMediaError());
    v.addEventListener('volumechange', () => {
      this.muteBtn.innerHTML = v.muted || v.volume === 0 ? icons.mute : v.volume < 0.5 ? icons.volumeLow : icons.volume;
      this.volSlider.value = String(v.muted ? 0 : v.volume);
      if (!v.muted) remember('media.videoVolume', String(v.volume));
    });
    v.addEventListener('click', () => this.togglePlay());
    v.addEventListener('dblclick', () => this.toggleFullscreen());

    this.q('[data-close]').addEventListener('click', () => this.close());
    this.playBtn.addEventListener('click', () => this.togglePlay());
    this.q('[data-back]').addEventListener('click', () => this.skip(-10));
    this.q('[data-fwd]').addEventListener('click', () => this.skip(10));
    this.muteBtn.addEventListener('click', () => {
      v.muted = !v.muted;
    });
    this.volSlider.addEventListener('input', () => this.setVolume(Number(this.volSlider.value)));
    this.faultEl.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('[data-retry]')) this.retry();
    });
    this.rateBtn.addEventListener('click', () => this.cycleRate());
    this.vizBtn.addEventListener('click', () => this.toggleViz());
    this.ccBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.toggleSubMenu();
    });
    // Offered only once the browser has said there is something to play to.
    this.stopAirPlayWatch = watchAirPlay(this.video, (available) => {
      this.browserReceiver = available;
      this.showReceiverButton();
    });
    // And when it goes there, what it is given has to be something the
    // receiver can decode; see onRemoteChange.
    watchRemoteState(this.video, this.onRemoteChange);
    this.airplayBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // Where the network has renderers on it there is a choice to make, so
      // the button opens the list. Where it has none, the only thing behind
      // it is the browser's own picker and a menu of one would be furniture.
      // Still being asked is not none (receiverPress): a stale answer is
      // asked again here, and the menu opens on the wait.
      void this.findReceivers();
      if (receiverPress(knownRenderers().length, renderersPending()) === 'menu') {
        if (this.castMenu.hidden) this.buildCastMenu(knownRenderers());
        this.toggleCastMenu();
      } else showAirPlayPicker(this.video);
    });
    this.audioBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.toggleAudioMenu();
    });
    // Anywhere else dismisses the menus, including the video itself — but
    // not a menu's own button, whose click is what toggles it closed.
    this.root.addEventListener('pointerdown', (ev) => {
      const target = ev.target as Node;
      for (const m of this.menus) {
        if (!m.el.hidden && !m.el.contains(target) && !m.button.contains(target)) {
          this.toggleMenu(m.el, m.button, false);
        }
      }
    });
    this.cropBtn.addEventListener('click', () => this.toggleCrop());
    this.q('[data-rotate]').addEventListener('click', () => this.rotate(1));
    // A link to this film, on top of whatever listing it was opened from —
    // so closing it leaves the recipient somewhere, rather than nowhere.
    this.q('[data-share]').addEventListener('click', () => {
      void shareItem(this.item.id, this.item.name);
    });
    window.addEventListener('resize', this.onResize);
    this.fsBtn.addEventListener('click', () => this.toggleFullscreen());
    const pipBtn = this.q('[data-pip]');
    if (!('requestPictureInPicture' in HTMLVideoElement.prototype)) pipBtn.hidden = true;
    pipBtn.addEventListener('click', () => {
      if (document.pictureInPictureElement) void document.exitPictureInPicture();
      else void this.video.requestPictureInPicture().catch(() => {});
    });

    this.bindSeek();

    // Dragging up and down moves between videos, and moves the picture with
    // the finger while it does: the file being left stays on screen, the one
    // being reached comes in behind it, and neither of them is the black
    // rectangle a bare source change puts there. The controls are excluded
    // where the gesture starts — a finger travelling along the seek bar is
    // scrubbing.
    // The drag between films; the deck is shared with the picture viewer.
    new SlideDeck<Item>({
      root: this.root,
      layer: this.q('[data-slides]'),
      prev: this.q('[data-prev]'),
      next: this.q('[data-next]'),
      axis: 'y',
      ignore: '.vo-controls, .vo-top',
      extent: () => this.root.clientHeight,
      capture: () => this.captureFrame(),
      neighbour: (dir) => findKind(this.opts.nav!.src, this.navIndex + dir, dir, 'video'),
      preview: (item) => previewUrl(item.id, item.mtime),
      // The still goes up before the layer comes down, showing the very
      // picture the layer just carried into place: without that order there
      // is a frame of the file being left, which is what the drag was
      // supposed to have moved away from.
      arrive: (n) => this.showPoster(n.item),
      // Go to the item that was previewed rather than searching again. A
      // second search could land somewhere else if the listing changed
      // while the finger was down, and then the picture that slid in would
      // not be the file that opened.
      open: (n) => this.goTo(n.item, n.index),
      fallback: (dir) => void this.step(dir),
      closed: () => this.closed,
    });
    // A flick fast enough to arrive with no movement in between never
    // becomes a drag, so the same gesture is recognised the other way as
    // well. watchSwipes stands down for anything the drag already handled.
    watchSwipes(
      this.root,
      (sw) => {
        if (sw.dir !== 'up' && sw.dir !== 'down') return false;
        void this.step(sw.dir === 'up' ? 1 : -1);
        return true;
      },
      '.vo-controls, .vo-top',
    );

    this.root.addEventListener('pointermove', this.onActivity);
    this.root.addEventListener('pointerdown', this.onActivity);
    document.addEventListener('keydown', this.onKey, true);
    document.addEventListener('fullscreenchange', this.onFsChange);

    this.saveTimer = window.setInterval(() => this.persist(false), SAVE_EVERY_MS);
  }

  /**
   * The bar follows the finger whatever is behind it. Where the element
   * seeks for free it seeks as the finger moves; where a seek is a request
   * — a television, or a conversion that reopens per seek — the bar and
   * the clock move with the finger and the request is sent once, on
   * release. A converted stream used to commit on the first touch and
   * ignore the rest, which on a phone made a drag a seek to wherever the
   * finger first landed.
   */
  private bindSeek(): void {
    const toTime = (ev: PointerEvent): number => {
      const rect = this.seekEl.getBoundingClientRect();
      const frac = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      return frac * this.totT();
    };
    const follow = (ev: PointerEvent): void => {
      const t = toTime(ev);
      if (this.tv) this.tv.pos = t;
      else if (this.transcoding) this.seekAt = t;
      else this.video.currentTime = t;
      this.onTime();
    };
    this.seekEl.addEventListener('pointerdown', (ev) => {
      if (this.totT() <= 0) return;
      this.seeking = true;
      this.seekEl.setPointerCapture(ev.pointerId);
      follow(ev);
      this.previewAt(ev);
    });
    this.seekEl.addEventListener('pointermove', (ev) => {
      if (this.seeking) follow(ev);
      // The frame under the pointer: hovering for a pointer that can hover,
      // and for a finger only while it drags, a finger that is not touching
      // the bar being nowhere.
      if (this.seeking || ev.pointerType !== 'touch') this.previewAt(ev);
    });
    this.seekEl.addEventListener('pointerleave', () => {
      if (!this.seeking) this.hidePreview();
    });
    const end = (ev: PointerEvent): void => {
      if (!this.seeking) return;
      this.seeking = false;
      if (this.tv) this.seekTo(this.tv.pos);
      else if (this.transcoding) this.seekTo(this.seekAt);
      // A finger lifted is gone; a mouse released over the bar is still
      // hovering it, and its leaving is what takes the preview down.
      if (ev.pointerType === 'touch' || !this.seekEl.matches(':hover')) this.hidePreview();
    };
    this.seekEl.addEventListener('pointerup', end);
    this.seekEl.addEventListener('pointercancel', end);
  }

  /**
   * Put the preview over the moment under the pointer: the box, its place and
   * the time follow the pointer at once, and the frame is asked for without
   * anything waiting on it (SeekFrames) — the picture already up stays,
   * dimmed, until the one for this moment arrives.
   */
  private previewAt(ev: PointerEvent): void {
    const dur = this.totT();
    if (dur <= 0) return;
    const bar = this.seekEl.getBoundingClientRect();
    if (bar.width <= 0) return;
    const x = ev.clientX - bar.left;
    if (!this.previewGeom) this.openPreview();
    const g = this.previewGeom!;
    const ms = momentAt(x, bar.width, dur);
    this.previewEl.style.transform = `translateX(${previewLeft(x, g.boxW, bar.width)}px)`;
    this.previewTime.textContent = formatDuration(ms / 1000);
    this.previewMs = ms;
    this.previewEl.classList.toggle('waiting', this.previewShownMs !== ms);
    this.frames.at(ms);
  }

  /**
   * Size the box for this showing: to the player and the picture as it is on
   * screen (previewBox) — the element's own shape where it has one, else the
   * shape the library read, turned as the player turns the film.
   */
  private openPreview(): void {
    const player = this.root.getBoundingClientRect();
    const v = this.video;
    const shape = shapeRatio(this.aspect);
    const aspect =
      shape > 0
        ? shape
        : v.videoWidth > 0 && v.videoHeight > 0
          ? v.videoWidth / v.videoHeight
          : this.item.width && this.item.height
            ? this.item.width / this.item.height
            : 16 / 9;
    const turns = Math.round(this.rotation / 90);
    const g = previewBox({
      playerW: player.width,
      playerH: player.height,
      aspect,
      quarterTurns: turns,
      dpr: window.devicePixelRatio || 1,
    });
    this.previewGeom = g;
    this.previewFrame.style.width = `${g.boxW}px`;
    this.previewFrame.style.height = `${g.boxH}px`;
    // The frame comes as the file has it; a film the player has turned is
    // turned here the same way, inside a box already the turned shape —
    // placed by its centre and turned about it, as the picture itself is.
    const odd = turns % 2 !== 0;
    this.previewImg.style.width = `${odd ? g.boxH : g.boxW}px`;
    this.previewImg.style.height = `${odd ? g.boxW : g.boxH}px`;
    // A reshaped film's frames come at the file's shape, and fill the box.
    this.previewImg.classList.toggle('reshaped', shape > 0);
    this.previewImg.style.transform = `translate(-50%, -50%)${this.rotation ? ` rotate(${this.rotation}deg)` : ''}`;
    this.previewEl.hidden = false;
  }

  /** Take the preview down, and stop making frames for it. */
  private hidePreview(): void {
    if (this.previewEl.hidden) return;
    this.previewEl.hidden = true;
    this.previewGeom = null;
    this.previewMs = -1;
    this.previewShownMs = -1;
    this.previewGen++;
    this.previewImg.removeAttribute('src');
    this.frames.stop();
  }

  /**
   * Put a frame up once it is decoded, off the page's own time: a picture
   * swapped in before it is decoded is a blank box for a moment. A later
   * frame supersedes one still decoding, and the box says whether what it
   * shows is the moment under the pointer.
   */
  private showFrame(url: string, ms: number): void {
    const gen = ++this.previewGen;
    const probe = new Image();
    probe.src = url;
    void probe
      .decode()
      .catch(() => {})
      .then(() => {
        if (gen !== this.previewGen || this.previewEl.hidden) return;
        this.previewImg.src = url;
        this.previewShownMs = ms;
        this.previewEl.classList.toggle('waiting', ms !== this.previewMs);
      });
  }

  // ---- event handlers --------------------------------------------------

  private onPlayState = (): void => {
    const playing = !this.video.paused;
    setPlaybackState(playing); // so the desktop's own controls follow
    this.playBtn.innerHTML = icons[playButtonIcon(playing)];
    this.flash(playing ? icons.play : icons.pause);
    if (playing) this.scheduleHide();
    else {
      this.showControls();
      this.persist(true);
    }
  };

  private onTime = (): void => {
    // A film that is playing is not a film that cannot be played. Whatever
    // put the fault up — a feed that came apart, an error about a source
    // that has since been replaced — the picture is the answer, and a
    // message contradicting it is worse than none: it offers a Try again
    // that reloads and interrupts what was working.
    const t = this.video.currentTime;
    if (this.faulted && !this.video.paused && t > this.lastTick) this.clearFault();
    this.lastTick = t;
    if (!this.decodeChecked && this.video.currentTime > this.checkAt) {
      this.checkDecodes();
    }
    this.countPlay();
    this.checkSkips();
    this.paint();
  };

  /**
   * Count this file as played, once, when it has actually played.
   *
   * Measured against the element's own clock rather than the wall's, so a
   * paused film never creeps over the line — and against how far it has run
   * *since this file was loaded*, so resuming a film at ninety minutes does
   * not count a play the instant the clock is read.
   */
  private countPlay(): void {
    if (this.played) return;
    const at = this.curT();
    if (this.playFrom < 0) this.playFrom = at;
    if (at - this.playFrom < PLAY_AFTER) return;
    this.played = true;
    recordPlay(this.item.id);
  }

  /** Write the clock and the bar from wherever playback currently is. */
  private paint(): void {
    // While a converted stream is being scrubbed the bar shows the finger,
    // since the stream will not move until it is released.
    const t = this.seeking && this.transcoding && !this.tv ? this.seekAt : this.curT();
    const dur = this.totT();
    this.timeEl.textContent = `${formatDuration(t)} / ${formatDuration(dur)}`;
    this.seekFill.style.width = dur > 0 ? `${clamp((t / dur) * 100, 0, 100)}%` : '0%';
    // The slider says where it is, for a reader that cannot see the bar.
    this.seekEl.setAttribute('aria-valuenow', String(Math.round(t)));
    this.seekEl.setAttribute('aria-valuemax', String(Math.round(dur)));
    this.seekEl.setAttribute('aria-valuetext', `${formatDuration(t)} of ${formatDuration(dur)}`);
  }

  private onProgress = (): void => {
    const v = this.video;
    const dur = this.totT();
    if (dur <= 0 || v.buffered.length === 0) return;
    const end = this.tcOffset + v.buffered.end(v.buffered.length - 1);
    this.seekBuf.style.width = `${clamp((end / dur) * 100, 0, 100)}%`;
  };

  private onEnded = (): void => {
    this.persist(true);
    this.showControls();
    // A finished file rolls on to the next video by itself. If it was the
    // last one the player stays put, where the flash offers a replay.
    void this.step(1, { onward: true }).then((moved) => {
      if (!moved && !this.closed) this.flash(icons.restart);
    });
  };

  private onKey = (ev: KeyboardEvent): void => {
    if (this.closed || nativeControlKey(ev)) return;
    switch (ev.key) {
      case 'Escape':
        // Whatever is on top is the thing Escape closes: the key help, then
        // any of the three menus, then the player.
        if (!this.helpEl.hidden) {
          this.toggleHelp(false);
          break;
        }
        if (this.anyMenuOpen()) {
          this.closeMenus();
          break;
        }
        if (document.fullscreenElement) break; // browser exits fullscreen first
        this.close();
        break;
      case '?':
        this.toggleHelp();
        break;
      case ' ':
      case 'k':
        this.togglePlay();
        break;
      case 'ArrowLeft':
      case 'j':
        this.skip(-10);
        break;
      case 'ArrowRight':
      case 'l':
        this.skip(10);
        break;
      case 'Home':
        this.seekTo(0);
        break;
      case 'End':
        this.seekTo(Math.max(0, this.totT() - 1));
        break;
      case 'ArrowUp':
        this.nudgeVolume(0.05);
        break;
      case 'ArrowDown':
        this.nudgeVolume(-0.05);
        break;
      case 'f':
        this.toggleFullscreen();
        break;
      case 'm':
        this.video.muted = !this.video.muted;
        break;
      case 'c':
        this.cycleSubtitle();
        break;
      case 's':
        if (this.offer) void this.applySkip(this.offer, 'button');
        break;
      case 'a':
        this.cycleAudio();
        break;
      case 'r':
        this.rotate(1);
        break;
      case 'R':
        this.rotate(-1);
        break;
      default:
        return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    this.onActivity();
  };

  private onFsChange = (): void => {
    this.fsBtn.innerHTML = document.fullscreenElement ? icons.minimize : icons.maximize;
    this.syncViz();
    // Entering or leaving fullscreen changes the overlay's dimensions,
    // which a quarter-turned video is sized against.
    requestAnimationFrame(() => this.applyPicture());
  };

  private onActivity = (): void => this.showControls();

  // ---- behaviors -------------------------------------------------------

  /**
   * Move the volume the way the slider does, wherever the sound is: while a
   * television is playing, the element is silent and the set's own volume
   * is the one that means anything — the keys used to write to the element
   * anyway, which changed nothing anyone could hear.
   */
  private nudgeVolume(delta: number): void {
    const level = clamp(Number(this.volSlider.value) + delta, 0, 1);
    this.volSlider.value = String(level);
    this.setVolume(level);
  }

  /**
   * Set the level wherever the sound is. While a television is playing,
   * the element is silent and the set's own volume is the one that means
   * anything — and it is a round trip per change, so a slider being dragged
   * is sent once it has settled rather than dozens of times a second.
   */
  private setVolume(level: number): void {
    if (this.tv) {
      window.clearTimeout(this.castVolTimer);
      this.castVolTimer = window.setTimeout(() => this.tv?.cast.volume(level * 100), 150);
      return;
    }
    this.video.muted = false;
    this.video.volume = level;
  }

  private togglePlay(): void {
    if (this.tv) {
      this.tv.toggle();
      this.playBtn.innerHTML = icons[playButtonIcon(this.tv.playing)];
      return;
    }
    if (this.video.paused) void this.video.play().catch(() => {});
    else this.video.pause();
  }

  private skip(sec: number): void {
    const d = this.totT() || Infinity;
    this.seekTo(clamp(this.curT() + sec, 0, d));
    this.flash(sec < 0 ? icons.back10 : icons.fwd10);
  }

  private cycleRate(): void {
    if (this.tv) return; // the element is not what is playing
    const i = RATES.indexOf(this.video.playbackRate);
    const rate = RATES[(i + 1) % RATES.length] ?? 1;
    this.video.playbackRate = rate;
    this.rateBtn.textContent = `${rate}×`;
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (this.root.requestFullscreen) {
      void this.root.requestFullscreen().catch(() => {
        // iOS Safari: fall back to the native video fullscreen.
        const v = this.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
        v.webkitEnterFullscreen?.();
      });
    } else {
      const v = this.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
      v.webkitEnterFullscreen?.();
    }
  }

  private flash(icon: string): void {
    this.centerFlash.innerHTML = icon;
    this.centerFlash.classList.remove('pop');
    void this.centerFlash.offsetWidth; // restart animation
    this.centerFlash.classList.add('pop');
  }

  /**
   * Reveal the controls, and arm their retreat again if something is
   * playing. Re-arming here rather than at each call site is what keeps them
   * from becoming permanent: showControls runs from several places that are
   * not user activity — a rejected play(), a stream error, the end of the
   * file — and a converted video reaches one of them on every seek, because
   * replacing the source interrupts the play() it just issued.
   */
  private showControls(): void {
    this.root.classList.remove('idle');
    this.syncViz();
    if (this.video.paused) window.clearTimeout(this.hideTimer);
    else this.scheduleHide();
  }

  /**
   * Paint only while it is on screen.
   *
   * The panel lives in the control furniture and goes with it, and a
   * fullscreen film has no furniture at all — so the analyser is told to
   * stop rather than drawing every frame into something nobody can see.
   * Reading the analyser is what makes the first sound after silence appear
   * in the next frame, but nothing here is being read while it is hidden.
   */
  private syncViz(): void {
    if (!this.spectrum.isOpen) return;
    if (this.root.classList.contains('idle') || document.fullscreenElement) this.spectrum.viz.stop();
    else this.spectrum.viz.start();
  }

  /** Whether any of the player's menus is open — they anchor to controls. */
  private anyMenuOpen(): boolean {
    return this.menus.some((m) => !m.el.hidden);
  }

  private closeMenus(): void {
    for (const m of this.menus) if (!m.el.hidden) this.toggleMenu(m.el, m.button, false);
  }

  // ---- skipping the credits ----------------------------------------------

  /**
   * This episode's marks, from the server, which found them in the sound
   * that recurs across the season. Nothing is offered until they arrive,
   * and a film that is nobody's episode has none to fetch.
   */
  private async loadMarks(): Promise<void> {
    if (!this.item.series) return;
    const id = this.item.id;
    const marks = await this.marksFor(id);
    if (this.closed || this.item.id !== id) return;
    this.marks = marks;
    this.checkSkips();
  }

  private async marksFor(id: string): Promise<Marks | null> {
    try {
      const m = await getSkip(id);
      return marksEmpty(m) ? null : m;
    } catch {
      return null; // no marks is the ordinary case, and a failure reads the same
    }
  }

  /**
   * Offer the skip the position calls for. The one skip taken by itself
   * is the intro of an episode arrived at by skipping the previous one's
   * credits, since that is what the viewer asked for — once, so seeking
   * back into it afterwards is offered the button and not thrown out.
   */
  private checkSkips(): void {
    if (this.faulted) return;
    const offer = skipOffer(this.marks, this.curT(), this.totT());
    if (offer !== this.offer) {
      this.offer = offer;
      this.skipBtn.hidden = offer === null;
      if (offer) this.skipBtn.textContent = offer === 'intro' ? 'Skip intro' : this.creditsLabel();
    }
    if (offer === 'intro' && this.skipIntroOnArrival) void this.applySkip('intro', 'arrival');
  }

  /** What the credits button does: on to the next episode, where there is a listing to find one in. */
  private creditsLabel(): string {
    return this.opts.nav ? 'Next episode' : 'Skip credits';
  }

  /**
   * Take a skip. The intro is a seek to its end; the credits are the next
   * episode, begun past its own intro (step), or the end of this one where
   * there is nothing to go on to.
   */
  private async applySkip(offer: SkipOffer, how: 'button' | 'arrival'): Promise<void> {
    const m = this.marks;
    if (!offer || !m || this.closed) return;
    this.offer = null;
    this.skipBtn.hidden = true;
    if (offer === 'intro') {
      this.skipIntroOnArrival = false;
      this.seekTo(m.introEnd!);
      if (how === 'arrival') showToast('Skipped the intro');
      return;
    }
    const moved = await this.step(1, { pastCredits: true });
    if (!moved && !this.closed) this.seekTo(Math.max(0, this.totT() - 0.1));
  }

  /**
   * Record the episode as finished, whatever the clock says. Its credits
   * are being skipped, and a position saved at the credits would count it
   * as unwatched and resume it there.
   */
  private persistDone(): void {
    const d = this.totT();
    if (d <= 0) {
      this.persist(true);
      return;
    }
    this.lastSaved = d;
    savePosition(this.item.id, d, d);
    this.opts.onPosition?.(this.item.id, d, d);
  }

  /** Show the keys, or put them away. */
  private toggleHelp(show = this.helpEl.hidden): void {
    this.helpEl.hidden = !show;
    this.showControls();
  }

  private scheduleHide(): void {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      // Not while a menu is open: it is anchored to a control, and the
      // subtitle menu was the only one this asked about until the
      // soundtrack and TV menus faded away under a reading viewer.
      if (!this.video.paused && !this.seeking && !this.anyMenuOpen()) {
        this.root.classList.add('idle');
        this.syncViz();
      }
    }, HIDE_CONTROLS_MS);
  }

  /** Persist the playback position (deduplicated unless forced). */
  private persist(force: boolean): void {
    const t = this.curT();
    const d = this.totT();
    if (!shouldSave(t, this.lastSaved, force)) return; // the rule is tested
    this.lastSaved = t;
    savePosition(this.item.id, t, d);
    this.opts.onPosition?.(this.item.id, t, d);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    releaseThumbs();
    this.hidePreview();
    this.frames.reset();
    this.persist(true);
    // A film left playing on a television with nothing on screen to stop it
    // would need the set's own remote to end; closing the player ends it.
    if (this.tv) this.endCast(false);
    window.clearInterval(this.saveTimer);
    this.stopPrep();
    this.stopCount();
    window.clearTimeout(this.audioWatch);
    window.clearTimeout(this.castVolTimer);
    this.stopSoundFix();
    this.stopAirPlayWatch();
    window.clearTimeout(this.hideTimer);
    document.removeEventListener('keydown', this.onKey, true);
    document.removeEventListener('fullscreenchange', this.onFsChange);
    window.removeEventListener('resize', this.onResize);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    this.video.pause();
    this.video.removeAttribute('src');
    this.feed?.stop();
    this.feed = null;
    this.video.load();
    // The graph and its context go with the element that was routed into
    // it: a browser allows only a handful of contexts, and a viewer who
    // opens the spectrum on film after film would use them all up.
    this.spectrum.viz.dispose();
    this.root.classList.remove('open');
    this.releaseFocus();
    document.body.classList.remove('viewing');
    releaseScroll();
    this.releaseKeys();
    playingVideo(null);
    window.setTimeout(() => this.root.remove(), 200);
    this.opts.onClose?.();
  }
}
