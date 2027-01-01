/**
 * Adapted from DeepSeek Harness ui-chat at da0d9842537f4ce472691d53ad9467eaa5a0b0a8:
 * packages/client/ui-chat/src/client/chat/use-scroll-follow.ts (controller),
 * use-chat-viewport.ts (scroll attribution and size observation),
 * use-chat-reading.ts (tail-follow policy).
 *
 * MIT License
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/** Independent bottom-follow intent and native scrolling, without paging or DOM observers. */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

/** Scroll position, caller-supplied floor, and viewport height; raw measurements use the physical floor. */
interface ViewportMetrics {
  readonly top: number
  readonly floor: number
  readonly height: number
}

/**
 * Read one scrollport without measuring its children.
 * @param element - scrolling element.
 * @returns current position and range.
 */
function scrollMetrics(element: HTMLElement): ViewportMetrics {
  const height = element.clientHeight
  return { top: element.scrollTop, height, floor: Math.max(0, element.scrollHeight - height) }
}

/** One scrollport's follow intent; native animation progress does not count as reader movement. */
class ScrollFollow {
  private static readonly owners = new WeakMap<HTMLElement, ScrollFollow>()
  private target: number | null = null
  private sampledTop: number | undefined

  /**
   * @param following - initial follow intent.
   * @param threshold - accepted distance from the floor, in pixels.
   */
  constructor(private following: boolean, private readonly threshold: number) {}

  /**
   * Find the mounted controller for reading-position compensation.
   * @param element - scrollport with an optional follow owner.
   * @returns its controller, when bound.
   */
  static forElement(element: HTMLElement): ScrollFollow | undefined { return this.owners.get(element) }

  /**
   * Share this controller with reading-position compensation for the same scrollport.
   * @param element - owned scrollport.
   * @returns release the association on unmount or close.
   */
  bind(element: HTMLElement): () => void {
    ScrollFollow.owners.set(element, this)
    return () => { if (ScrollFollow.owners.get(element) === this) ScrollFollow.owners.delete(element) }
  }

  /**
   * Expose follow intent independently of the current offset.
   * @returns whether content growth should follow the floor.
   */
  get active(): boolean { return this.following }

  /**
   * Expose outstanding native motion before accepting reader input.
   * @returns whether a native follow animation has an outstanding target.
   */
  get animating(): boolean { return this.target !== null }

  /**
   * Classify bottom arrivals using this scrollport's own tolerance.
   * @param metrics - current scroll geometry.
   * @returns whether the position is within the follow threshold.
   */
  nearBottom(metrics: ViewportMetrics): boolean { return Math.abs(metrics.floor - metrics.top) <= this.threshold }

  /**
   * Commit caller-owned follow decisions without moving the scrollport.
   * @param active - externally committed follow intent.
   */
  setFollowing(active: boolean): void {
    this.following = active
    if (!active) this.target = null
  }

  /** Adopt the next visible layout as a fresh reader position. */
  reset(): void {
    this.setFollowing(false)
    this.sampledTop = undefined
  }

  /**
   * Adopt delivered scrolling while retaining intent during native animation.
   * @param metrics - current geometry.
   * @param movedByReader - caller attribution; omitted callers compare the last sampled position.
   * @returns updated follow intent.
   */
  sample(metrics: ViewportMetrics, movedByReader = this.sampledTop === undefined
    || Math.abs(metrics.top - this.sampledTop) > 0.5): boolean {
    this.sampledTop = metrics.top
    if (!this.animating && movedByReader) this.following = this.nearBottom(metrics)
    return this.active
  }

  /**
   * Settle native scrolling; an off-target stop releases follow intent.
   * @param metrics - actual geometry delivered at scrollend.
   * @returns follow intent after completing or interrupting native motion.
   */
  settle(metrics: ViewportMetrics): boolean {
    const target = this.target
    this.target = null
    return this.sample(metrics, target === null ? undefined
      : Math.abs(metrics.top - Math.min(target, metrics.floor)) > this.threshold)
  }

  /**
   * Position immediately and adopt the resulting follow intent.
   * @param element - scrolling element.
   * @param metrics - geometry before positioning.
   * @param top - requested offset, clamped to the measured range.
   * @returns geometry after positioning.
   */
  jump(element: HTMLElement, metrics: ViewportMetrics, top: number): ViewportMetrics {
    const animated = this.animating
    this.target = null
    const target = Math.max(0, Math.min(metrics.floor, top))
    if (animated) element.scrollTo({ top: target, behavior: 'instant' })
    else if (target !== metrics.top) element.scrollTop = target
    const landed = { ...metrics, top: element.scrollTop }
    this.sampledTop = landed.top
    this.following = this.nearBottom(landed)
    return landed
  }

  /**
   * Follow the measured floor, respecting reduced motion for smooth requests.
   * Smooth requests preserve an outstanding target; immediate follow updates
   * retarget active motion when content changes the floor.
   * Within-tolerance positioning is immediate while no animation is outstanding.
   * @param element - scrolling element.
   * @param metrics - current geometry.
   * @param behavior - native animation for growth, or immediate positioning unless motion is already active.
   * @returns current geometry; smooth requests retain their starting position until native scroll delivery.
   */
  toBottom(element: HTMLElement, metrics: ViewportMetrics, behavior: 'instant' | 'smooth'): ViewportMetrics {
    this.following = true
    if (metrics.top === metrics.floor) return this.jump(element, metrics, metrics.floor)
    if (behavior === 'instant' && this.animating) {
      // Content grew under an outstanding animation: retarget it instead of cutting to the floor.
      if (this.target !== metrics.floor) {
        this.target = metrics.floor
        element.scrollTo({ top: metrics.floor, behavior: 'smooth' })
      }
      return metrics
    }
    if (behavior === 'instant' || (!this.animating && this.nearBottom(metrics))) return this.jump(element, metrics, metrics.floor)
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return this.jump(element, metrics, metrics.floor)
    }
    if (this.target === null) {
      this.target = metrics.floor
      element.scrollTo({ top: metrics.floor, behavior: 'smooth' })
    }
    return metrics
  }

  /**
   * Cancel native motion before a reader gesture; only subsequent actual movement changes follow intent.
   * @param element - scrolling element.
   * @param metrics - position at interruption.
   */
  interrupt(element: HTMLElement, metrics: ViewportMetrics): void {
    if (!this.animating) return
    this.target = null
    this.sampledTop = metrics.top
    element.scrollTo({ top: metrics.top, behavior: 'instant' })
  }
}

/**
 * Retain one independent follow controller without React updates for scroll samples.
 * @param initial - initial follow intent.
 * @param threshold - accepted distance from the floor, in pixels.
 * @returns the stable controller shared by the caller's scroll and resize handlers.
 */
function useScrollFollow(initial: boolean, threshold: number): ScrollFollow {
  const [follow] = useState(() => new ScrollFollow(initial, threshold))
  return follow
}

// DSH uses FOLLOW_THRESHOLD (24px) + 1 for its follow controller.
const FOLLOW_THRESHOLD = 25

/** Adapt DSH's follow controller to the existing Radix scroll-area contract. */
export function useChatScroll(sessionId: string | null, layoutVersion: unknown) {
  const rootRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const follow = useScrollFollow(true, FOLLOW_THRESHOLD)
  const syncRef = useRef<((toBottom?: boolean) => void) | null>(null)
  const [showLatest, setShowLatest] = useState(false)

  const toLatest = useCallback(() => {
    follow.setFollowing(true)
    syncRef.current?.(true)
  }, [follow])

  useLayoutEffect(() => {
    follow.reset()
    follow.setFollowing(true)
    setShowLatest(false)
    const viewport = rootRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')
    const content = contentRef.current
    if (!viewport || !content) return
    let attached = true
    let acknowledgedTop = viewport.scrollTop
    let touchY: number | undefined
    const refresh = (metrics: ViewportMetrics) => {
      setShowLatest(!follow.active && Math.abs(metrics.floor - metrics.top) > 1)
    }
    const sample = () => {
      const metrics = scrollMetrics(viewport)
      // DSH attributes native range clamping to layout, not reader movement.
      const previousTop = Math.min(acknowledgedTop, metrics.floor)
      const movedByReader = Math.abs(metrics.top - previousTop) > 0.5
      if (movedByReader) {
        // Retain EAiCoding's immediate pause for even a small upward read.
        if (metrics.top < previousTop) follow.setFollowing(false)
        else follow.sample(metrics, true)
      }
      acknowledgedTop = metrics.top
      return metrics
    }
    const sync = (toBottom = false) => {
      if (!attached) return
      // Observe unsampled reader movement before content/viewport resize can follow.
      let metrics = toBottom ? scrollMetrics(viewport) : sample()
      if (follow.active) metrics = follow.toBottom(viewport, metrics, 'instant')
      acknowledgedTop = metrics.top
      refresh(metrics)
    }
    const pause = () => {
      follow.interrupt(viewport, scrollMetrics(viewport))
      follow.setFollowing(false)
      refresh(scrollMetrics(viewport))
    }
    const onScroll = () => { sync() }
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) pause() }
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY }
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY
      if (nextY !== undefined && touchY !== undefined && nextY > touchY) pause()
      touchY = nextY
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof Element
        && event.target.closest('input, textarea, select, [contenteditable="true"]'))) return
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pause()
    }
    syncRef.current = sync
    viewport.addEventListener('scroll', onScroll, { passive: true })
    viewport.addEventListener('wheel', onWheel, { passive: true })
    viewport.addEventListener('touchstart', onTouchStart, { passive: true })
    viewport.addEventListener('touchmove', onTouchMove, { passive: true })
    viewport.addEventListener('keydown', onKeyDown)
    // Observe both streaming content and available viewport space before paint.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { sync() })
    observer?.observe(content)
    observer?.observe(viewport)
    sync(true)
    return () => {
      attached = false
      if (syncRef.current === sync) syncRef.current = null
      observer?.disconnect()
      viewport.removeEventListener('scroll', onScroll)
      viewport.removeEventListener('wheel', onWheel)
      viewport.removeEventListener('touchstart', onTouchStart)
      viewport.removeEventListener('touchmove', onTouchMove)
      viewport.removeEventListener('keydown', onKeyDown)
    }
  }, [sessionId, follow])

  useLayoutEffect(() => { syncRef.current?.() }, [sessionId, layoutVersion])

  return { rootRef, contentRef, showLatest, toLatest }
}
