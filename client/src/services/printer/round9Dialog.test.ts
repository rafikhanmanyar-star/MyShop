import { it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createThermalPrinter } from './thermalPrinter'
import { getPrinterStatus } from './printDocument'

it('keeps automatic receipt prompts unconfirmed and runs one explicit silent route per request', async () => {
  const adapter = createRequire(resolve('package.json'))('../electron/runtime/printers.js')
  const source = readFileSync(resolve('src/context/POSContext.tsx'), 'utf8')
  const flows = [...source.matchAll(/const shouldAutoPrint = [^;]+;\s*let printSucceeded = false;\s*if \(shouldAutoPrint\) \{[^}]+\}\s*showSaleToast\([\s\S]+?\n\s*\);/g)]
  expect(flows).toHaveLength(2)
  const printer = createThermalPrinter()
  const pdf = { name: 'Microsoft Print to PDF', isDefault: true }
  const paper = { name: 'Synthetic thermal', isDefault: false }
  let devices = [pdf, paper]
  let prefs = adapter.normaliseDevice({})
  const prompts: string[] = []
  const queued: string[] = []
  const guarded = vi.fn(async (_:string, requested?:string) => {
    const selected = adapter.pickPrinter(devices, prefs.receiptPrinter || requested)
    if (!selected.target) return { ...selected, ok: false }
    queued.push(selected.target.name)
    return { ok: true, printer: selected.target.name, reason: null }
  })
  const reload = () => window.dispatchEvent(new Event('myshop:printer-settings'))
  const old = (window as any).electronAPI
  const original = document.body.appendChild.bind(document.body)
  const attach = vi.spyOn(document.body, 'appendChild').mockImplementation(((node: HTMLElement) => {
    const result = original(node)
    if (node instanceof HTMLIFrameElement) {
      node.contentWindow!.focus = () => {}
      node.contentWindow!.print = () => { prompts.push('cancel') }
    }
    return result
  }) as any)
  const notifications: string[] = []
  try {
    ;(window as any).electronAPI = { printDocumentGuarded: guarded, getDeviceSettings: async () => prefs }
    reload()
    // The two checked fragments contain the actual online and offline auto-print decision and toast.
    for (const [body] of flows) {
      const execute = new Function('posSettings','printReceipt','completedSale','showSaleToast','thermalPrinterRef',
        'return (async()=>{' + body + '})()')
      for (const auto of [false,true]) {
        await execute({auto_print_receipt:auto}, printer.testPrint, {}, (text:string)=>notifications.push(text), {current:printer})
      }
    }
    expect(prompts).toEqual(['cancel','cancel'])
    expect(printer.lastPrintOutcome()).toMatchObject({ok:false,needsConfirm:true})
    expect(guarded).not.toHaveBeenCalled()
    expect(document.querySelectorAll('iframe')).toHaveLength(0)
    prefs = adapter.normaliseDevice({ printMethod:'silent',printMethodChosen:true })
    reload()
    expect(await printer.testPrint()).toBe(false)
    expect(getPrinterStatus().reason).toMatch(/saves to a file/)
    prefs = adapter.normaliseDevice({ ...prefs, receiptPrinter:paper.name })
    reload()
    expect(await printer.testPrint()).toBe(true)
    devices = []
    expect(await printer.testPrint()).toBe(false)
    expect(getPrinterStatus().reason).toMatch(/not installed/)
    prefs = adapter.normaliseDevice({ ...prefs, receiptPrinter:null })
    reload()
    expect(await printer.testPrint()).toBe(false)
    expect(getPrinterStatus().reason).toMatch(/No default/)
    expect(queued).toEqual([paper.name])
    expect(guarded).toHaveBeenCalledTimes(4)
    expect(prompts).toHaveLength(2)
    console.log('R9 receipt adapters', JSON.stringify({prompts,queued,notifications}))
    expect(notifications).toHaveLength(4)
    expect(notifications.join(' ')).not.toMatch(/Receipt printed/i)
    expect(notifications.filter(v=>v.includes('Receipt print requested'))).toHaveLength(2)
  } finally {
    attach.mockRestore()
    if (old===undefined) delete (window as any).electronAPI
    else (window as any).electronAPI = old
    reload()
  }
}, 15000)
