import { Assets } from "pixi.js";
import { Sound, sound as soundLibrary, type IMediaInstance } from "@pixi/sound";
import { JetLagGameConfig, assetBaseUrl } from "../Config";

/** Options for starting to play a sound */
export interface SoundPlayOptions {
  /** How loud, from 0 (silent) to 1 (full).  The default is the sound's volume. */
  volume?: number;
  /**
   * How fast to play it.  1 is normal, 2 is twice as fast (and an octave
   * higher), and 0.5 is half as fast (and an octave lower).  The default is the
   * sound's rate.
   */
  rate?: number;
}

/**
 * One playing copy of a sound.  `ISound.play()` makes one.  Use it to change or
 * stop that copy, without affecting any other copy of the same sound that is
 * playing at the same time.
 *
 * A sound might still be loading when it is played.  In that case, the copy
 * starts when the sound has loaded, and anything done to it until then (changing
 * its volume, stopping it) is remembered and applied then.
 */
export interface SoundInstance {
  /** How loud this copy is, from 0 (silent) to 1 (full) */
  volume: number;
  /**
   * How fast this copy plays.  1 is normal, 2 is twice as fast (and an octave
   * higher), and 0.5 is half as fast (and an octave lower).  Since a faster
   * sound is also higher, this is how to play one recording at different
   * pitches.
   */
  rate: number;
  /**
   * Where this copy is, in seconds from the start of the sound.  Set it to jump
   * to another place.  (It is 0 if the copy has ended or hasn't started yet.)
   */
  position: number;
  /** True if this copy is playing: it has not ended, been stopped, or been paused */
  readonly playing: boolean;
  /** Stop this copy, for good.  To play the sound again, call `ISound.play()`. */
  stop(): void;
  /** Pause this copy, so that `resume()` can start it again from the same place */
  pause(): void;
  /** Start a paused copy again */
  resume(): void;
}

/**
 * An abstract representation of a sound or a piece of music.
 *
 * We use ISound so that the rest of JetLag doesn't need to know which audio
 * library is underneath.
 *
 * The same sound can be playing more than once at the same time.  Each call to
 * `play()` makes another copy, and returns a `SoundInstance` for it.  The
 * methods of `ISound` itself work on every copy at once.
 *
 * NB:  Sound effects don't currently pause when a pause screen is showing.
 */
export interface ISound {
  /**
   * Play the sound, as a new, independent copy (the same sound can be played
   * more than once concurrently)
   *
   * @param options How loud and how fast to play this copy.  The defaults are
   *                the sound's `volume` and `rate`.
   *
   * @returns The new copy, in case you want to change or stop it
   */
  play(options?: SoundPlayOptions): SoundInstance;

  /** Stop every copy of the sound that is playing or paused */
  stop(): void;

  /** Pause every copy of the sound that is playing, so `resume()` can continue them */
  pause(): void;

  /** Start every paused copy of the sound again */
  resume(): void;

  /** True if any copy of the sound is playing (a paused copy is not playing) */
  readonly playing: boolean;

  /**
   * How loud the sound is, from 0 (silent) to 1 (full).  Setting it changes
   * every copy that is playing now, and sets the volume for copies that are
   * played later.  (A copy's own `volume` overrides this for just that copy.)
   */
  volume: number;

  /**
   * How fast the sound plays.  1 is normal, 2 is twice as fast (and an octave
   * higher), and 0.5 is half as fast (and an octave lower).  Setting it changes
   * every copy that is playing now, and sets the rate for copies that are played
   * later.  (A copy's own `rate` overrides this for just that copy.)
   */
  rate: number;
}

/**
 * One copy of a sound, as `SoundAdapter` makes it from an `@pixi/sound`
 * instance.  The library's instance is not there until the sound has loaded,
 * and the library reuses its instance objects when they end, so this keeps its
 * own record of what the copy should be like.
 */
class InstanceAdapter implements SoundInstance {
  /** The library's instance.  It is undefined until the sound has loaded, and after the copy ends */
  private inner?: IMediaInstance;
  /** Has this copy been stopped, or played to its end? */
  private done = false;
  /** Is this copy paused? */
  private paused = false;
  /** Things to do as soon as there is a library instance */
  private queued: ((i: IMediaInstance) => void)[] = [];
  /** How loud this copy is */
  private _volume: number;
  /** How fast this copy plays */
  private _rate: number;

  /** The library's sound, once it has loaded (undefined if it never loads) */
  private sound?: Sound;

  /**
   * Start a copy of a sound playing
   *
   * @param loaded  The library's sound, when it has loaded (it resolves to
   *                undefined if the sound could not be loaded)
   * @param loop    Should the copy start over when it ends?
   * @param volume  How loud the copy starts out
   * @param rate    How fast the copy starts out
   * @param onEnd   Called when the copy ends or is stopped, so the sound can forget it
   */
  constructor(private readonly loaded: Promise<Sound | undefined>, private readonly loop: boolean, volume: number, rate: number, private readonly onEnd: (i: InstanceAdapter) => void) {
    this._volume = volume;
    this._rate = rate;
    this.begin(0);
  }

  /** Start the library's instance playing, from `start` seconds in, once the sound has loaded */
  private begin(start: number) {
    this.loaded.then(sound => {
      if (!sound || this.done) return;
      this.sound = sound;
      // when it ends, forget it (the library reuses its instance objects)
      const hear = (i: IMediaInstance) => {
        if (this.done) { i.stop(); return; }
        const finished = () => { if (this.inner === i) { this.inner = undefined; this.finish(); } };
        i.once("end", finished);
        i.once("stop", finished);
        this.inner = i;
        if (this.paused) i.paused = true;
        this.queued.splice(0).forEach(f => f(i));
      };
      const r = sound.play({ start, volume: this._volume, speed: this._rate, loop: this.loop });
      if (r instanceof Promise) r.then(hear); else hear(r);
    });
  }

  /** Mark the copy as over, and tell the sound */
  private finish() {
    if (this.done) return;
    this.done = true;
    this.queued = [];
    this.onEnd(this);
  }

  /** Do something to the library's instance, as soon as there is one */
  private with(f: (i: IMediaInstance) => void) {
    if (this.done) return;
    if (this.inner) f(this.inner); else this.queued.push(f);
  }

  /** How loud this copy is */
  get volume() { return this._volume; }
  /** How loud this copy is */
  set volume(v: number) { this._volume = v; this.with(i => (i.volume = v)); }

  /** How fast this copy plays */
  get rate() { return this._rate; }
  /** How fast this copy plays */
  set rate(r: number) { this._rate = r; this.with(i => (i.speed = r)); }

  /** Where this copy is, in seconds from the start of the sound */
  get position() { return this.inner && this.sound ? this.inner.progress * this.sound.duration : 0; }
  /** Move this copy to a new place, in seconds from the start of the sound */
  set position(seconds: number) {
    // The library can't move a playing instance, so replace it with one that starts at the right place
    this.with(old => {
      this.inner = undefined;
      old.stop();
      this.begin(seconds);
    });
  }

  /** True if this copy has not ended, been stopped, or been paused */
  get playing() { return !this.done && !this.paused; }

  /** Stop this copy, for good */
  stop() {
    if (this.done) return;
    const i = this.inner;
    this.inner = undefined;
    this.finish();
    i?.stop();
  }

  /** Pause this copy */
  pause() {
    if (this.done) return;
    this.paused = true;
    this.with(i => (i.paused = true));
  }

  /** Start this copy again after a pause */
  resume() {
    if (this.done) return;
    this.paused = false;
    this.with(i => (i.paused = false));
  }
}

/**
 * Makes a `Sound` from `@pixi/sound` look like an `ISound`.  It keeps track of
 * the copies that are playing, so that the methods of `ISound` can work on all
 * of them.
 */
class SoundAdapter implements ISound {
  /** The copies that are playing or paused */
  private readonly instances = new Set<InstanceAdapter>();
  /** The volume of new copies */
  private _volume = 1;
  /** The rate of new copies */
  private _rate = 1;

  /**
   * @param loaded  The library's sound, when it has loaded
   * @param loop    Should copies start over when they end?
   */
  constructor(private readonly loaded: Promise<Sound | undefined>, private readonly loop: boolean) { }

  /**
   * Start a new copy of the sound
   *
   * @param options How loud and how fast to play this copy
   */
  play(options: SoundPlayOptions = {}) {
    const i = new InstanceAdapter(this.loaded, this.loop, options.volume ?? this._volume, options.rate ?? this._rate, i => this.instances.delete(i));
    this.instances.add(i);
    return i;
  }

  /** Stop every copy */
  stop() { [...this.instances].forEach(i => i.stop()); }
  /** Pause every copy */
  pause() { this.instances.forEach(i => i.pause()); }
  /** Resume every paused copy */
  resume() { this.instances.forEach(i => i.resume()); }
  /** True if any copy is playing */
  get playing() { return [...this.instances].some(i => i.playing); }

  /** The volume of the sound, for copies that are playing and for new copies */
  get volume() { return this._volume; }
  /** The volume of the sound, for copies that are playing and for new copies */
  set volume(v: number) { this._volume = v; this.instances.forEach(i => (i.volume = v)); }

  /** The rate of the sound, for copies that are playing and for new copies */
  get rate() { return this._rate; }
  /** The rate of the sound, for copies that are playing and for new copies */
  set rate(r: number) { this._rate = r; this.instances.forEach(i => (i.rate = r)); }
}

/**
 * AudioLibraryService provides a library of sound and music objects that can be
 * played at any time.  The only difference between sounds and music is that
 * music objects will always loop, whereas sound objects never will.
 */
export class AudioLibraryService {
  /** All of the sounds (non-looping audio) in the game, by name */
  private readonly sounds = new Map<string, ISound>();

  /** All of the music (looping audio) in the game, by name */
  private readonly music = new Map<string, ISound>();

  /** How much of the audio has loaded: 0 to 1, and 2 when it is all done (like `ImageLibraryService`) */
  private _loadingProgress = 2;

  /**
   * How much of the game's audio has loaded, for a loading screen: from 0 to
   * 1 while loading, and 2 once all of it is done (or if there is none), the
   * same as `ImageLibraryService.imageLoadingProgress`.
   */
  public get loadingProgress() { return this._loadingProgress; }

  /**
   * A promise that resolves once all of the game's audio has loaded (a file that
   * could not be loaded is reported on the console, and does not stop this).
   * Games don't need to wait for it: playing a sound that is still loading
   * works, and starts as soon as the sound has loaded.
   */
  public readonly loaded: Promise<void> = Promise.resolve();

  /**
   * Create the service, and start loading all of the game's audio files
   *
   * NB: Loading sounds is async.  It's possible that they will take a long time
   * to load, in which case playback is queued until they are loaded.  The
   * `loaded` promise and `loadingProgress` report on the loading.
   *
   * @param config The game-wide configuration
    *
    * @internal
   */
  constructor(config: JetLagGameConfig) {
    if (!config.resources) {
      return;
    }
    const base = assetBaseUrl(config);
    const sounds = config.resources.soundNames ?? [];
    const music = config.resources.musicNames ?? [];
    // Load every file through Pixi's loader, so that we can report progress.
    // A file that fails to load is reported, and then stays silent.
    const progress = new Map<string, number>();
    const total = sounds.length + music.length;
    if (total > 0) this._loadingProgress = 0;
    const load = (name: string, loop: boolean) => {
      Assets.add({ alias: name, src: base + name, data: { loop } });
      progress.set(name, 0);
      return Assets.load<Sound>(name, p => {
        progress.set(name, p);
        this._loadingProgress = [...progress.values()].reduce((a, b) => a + b, 0) / total;
      }).catch((e) => { console.error(`Unable to load audio asset '${name}'`, e); return undefined; });
    };
    const all: Promise<unknown>[] = [];
    for (let name of sounds) {
      const p = load(name, false);
      all.push(p);
      this.sounds.set(name, new SoundAdapter(p, false));
    }
    for (let name of music) {
      const p = load(name, true);
      all.push(p);
      this.music.set(name, new SoundAdapter(p, true));
    }
    this.loaded = Promise.all(all).then(() => { this._loadingProgress = 2; });
    // Browsers keep audio silent until the player does something.  The library
    // listens for clicks and touches, but not for keys, so listen for those, too.
    const unlock = () => {
      (soundLibrary.context as any).audioContext?.resume?.();
      document.removeEventListener("keydown", unlock, true);
    };
    document.addEventListener("keydown", unlock, true);
  }

  /**
   * Get a previously loaded Sound object.  It's an error to ask for a sound
   * that isn't in the list of sound names in the game's `Config`.
   *
   * @param soundName Name of the sound file to retrieve
   */
  getSound(soundName: string): ISound {
    const ret = this.sounds.get(soundName);
    if (!ret)
      throw new Error(`There is no sound named '${soundName}'`);
    return ret;
  }

  /**
   * Get a previously loaded Music object.  It's an error to ask for music that
   * isn't in the list of music names in the game's `Config`.
   *
   * @param musicName Name of the music file to retrieve
   */
  getMusic(musicName: string): ISound {
    const ret = this.music.get(musicName);
    if (!ret)
      throw new Error(`There is no music named '${musicName}'`);
    return ret;
  }

  /**
   * The volume of everything, from 0 (silent) to 1 (full).  This multiplies
   * with `musicVolume` and `sfxVolume`.
   */
  public get masterVolume() { return soundLibrary.volumeAll; }
  /** The volume of everything, from 0 (silent) to 1 (full) */
  public set masterVolume(volume: number) { soundLibrary.volumeAll = volume; }

  /**
   * The volume of all music, from 0 (silent) to 1 (full).  The default is 1.
   *
   * NB: Setting the volume of one copy of a sound, via `SoundInstance.volume`,
   * overrides this for that copy.
   */
  public get musicVolume() { return this._musicVolume; }
  /** The volume of all music, from 0 (silent) to 1 (full) */
  public set musicVolume(volume: number) {
    this._musicVolume = volume;
    this.music.forEach(m => (m.volume = volume));
  }
  /** The volume of all music, from 0 (silent) to 1 (full) */
  private _musicVolume = 1;

  /**
   * The volume of all sound effects, from 0 (silent) to 1 (full).  The default
   * is 1.
   *
   * NB: Setting the volume of one copy of a sound, via `SoundInstance.volume`,
   * overrides this for that copy.
   */
  public get sfxVolume() { return this._sfxVolume; }
  /** The volume of all sound effects, from 0 (silent) to 1 (full) */
  public set sfxVolume(volume: number) {
    this._sfxVolume = volume;
    this.sounds.forEach(s => (s.volume = volume));
  }
  /** The volume of all sound effects, from 0 (silent) to 1 (full) */
  private _sfxVolume = 1;

  /**
   * Is all audio muted?  Muting doesn't change any of the volume settings, so
   * unmuting puts everything back the way it was.
   */
  public get muted() { return this._muted; }
  /** Is all audio muted? */
  public set muted(muted: boolean) {
    this._muted = muted;
    if (muted) soundLibrary.muteAll(); else soundLibrary.unmuteAll();
  }
  /** Is all audio muted? */
  private _muted = false;
}
