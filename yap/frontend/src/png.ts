import { domToBlob } from 'modern-screenshot'

// Safari gives a blank canvas past about 16.7M pixels, so a tall page is drawn at a lower scale
const MAX_PIXELS = 16_000_000

export function pngScale(width: number, height: number, devicePixelRatio: number): number {
    return Math.min(devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / Math.max(1, width * height)))
}

// one PNG of the whole node as it looks on screen. elements marked data-png="skip" are left out
export async function savePng(node: HTMLElement, filename: string): Promise<void> {
    const blob = await domToBlob(node, {
        width: node.scrollWidth,
        height: node.scrollHeight,
        scale: pngScale(node.scrollWidth, node.scrollHeight, window.devicePixelRatio),
        backgroundColor: getComputedStyle(document.body).backgroundColor || '#ffffff',
        filter: el => !(el instanceof HTMLElement && el.dataset.png === 'skip'),
        timeout: 10000,
    })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = filename
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
