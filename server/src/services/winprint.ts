import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Cetak lewat spooler Windows (PowerShell bawaan), tanpa config/database: dipakai server (PRINTER_MODE=windows)
 * dan print agent di PC kiosk (PRINTER_MODE=remote, backend di cloud).
 */
const execFileAsync = promisify(execFile);

export class PrinterError extends Error {}

export interface Spooler {
  /** Kirim satu file PDF ke antrean printer; hasilnya penanda job untuk poll(). */
  submit(file: string, color: boolean, title: string): Promise<string | undefined>;
  /** Status job di antrean. Melempar PrinterError bila printer bermasalah. */
  poll(handle: string | undefined): Promise<{ pending: boolean; printed?: number }>;
}

/** Bandingkan rahasia (Bearer) tanpa bocor lewat waktu respons. */
export function sameSecret(a: string, b: string) {
  const h = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

/** stderr PowerShell bisa berupa CLIXML (dengan -EncodedCommand): ambil teks biasa + isi <S S="Error">, buang XML progres. */
export function psStderr(stderr: string): string {
  const decode = (s: string) =>
    s
      .replace(/_x([0-9A-F]{4})_/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  const errors = [...stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => decode(m[1]));
  const plain = stderr.replace(/#< CLIXML/g, '').replace(/<Objs[\s\S]*?(<\/Objs>|$)/g, '');
  return [plain, ...errors].join(' ').replace(/\s+/g, ' ').trim();
}

// Timeout longgar: di PC baru, pemakaian pertama Get-Printer "Preparing modules for first use" bisa > 30 detik
/** Jalankan skrip PowerShell; parameter lewat env var (bukan disisipkan ke skrip) → aman dari injection. */
async function powershell(script: string, env: Record<string, string>, timeout = 120_000) {
  // ProgressPreference: progress bar PowerShell ditulis ke stderr sebagai XML (CLIXML) dan terbaca sebagai error
  // Penanda selesai: sebagian driver printer membuat powershell.exe crash saat keluar, padahal skrip (dan job) sudah beres
  const wrapped = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; try { ${script} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }; [Console]::Out.WriteLine('${PS_DONE}'); [Console]::Out.Flush()`;
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')];
  const stdout = await execFileAsync('powershell.exe', args, { env: { ...process.env, ...env }, timeout, windowsHide: true }).then(
    (r) => r.stdout,
    (e: Error & { stdout?: string; stderr?: string; killed?: boolean; code?: number | string }) => {
      if (e.stdout?.includes(PS_DONE)) return e.stdout;
      if (e.killed) throw new PrinterError('Printer Windows tidak merespons (timeout). Cek printer lalu coba lagi.');
      throw new PrinterError(`Printer Windows: ${psStderr(e.stderr ?? '') || `PowerShell berhenti tanpa pesan (kode ${e.code})`}`);
    },
  );
  return stdout.replace(PS_DONE, '').trim();
}
const PS_DONE = 'CETAKIN_PS_DONE';

/** Render PDF per halaman (WinRT Windows.Data.Pdf) lalu cetak lewat System.Drawing.Printing, tanpa dialog. */
const WIN_PRINT_PS = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime, System.Drawing
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$ext = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$script:asOp = $ext | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
$script:asAct = $ext | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Wait-Op($op, [type]$t) { $task = $script:asOp.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(); $task.Result }
$file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:CETAKIN_FILE)) ([Windows.Storage.StorageFile])
$script:pdf = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$script:i = 0
$doc = New-Object System.Drawing.Printing.PrintDocument
$doc.DocumentName = $env:CETAKIN_TITLE
if ($env:CETAKIN_PRINTER) { $doc.PrinterSettings.PrinterName = $env:CETAKIN_PRINTER }
if (-not $doc.PrinterSettings.IsValid) { throw "Printer '$($doc.PrinterSettings.PrinterName)' tidak ditemukan" }
$doc.DefaultPageSettings.Color = $env:CETAKIN_COLOR -eq '1'
$doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController
$doc.add_QueryPageSettings({ param($s, $e)
  $p = $script:pdf.GetPage($script:i); $e.PageSettings.Landscape = $p.Size.Width -gt $p.Size.Height })
$doc.add_PrintPage({ param($s, $e)
  $page = $script:pdf.GetPage($script:i)
  $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions
  $opt.DestinationWidth = [uint32]($page.Size.Width * 200 / 96)
  $ms = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $script:asAct.Invoke($null, @($page.RenderToStreamAsync($ms, $opt))).Wait()
  $img = [System.Drawing.Image]::FromStream([System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($ms.GetInputStreamAt(0)))
  $area = $e.Graphics.VisibleClipBounds
  $k = [Math]::Min($area.Width / $img.Width, $area.Height / $img.Height)
  $w = $img.Width * $k; $h = $img.Height * $k
  $e.Graphics.DrawImage($img, $area.X + ($area.Width - $w) / 2, $area.Y + ($area.Height - $h) / 2, $w, $h)
  $img.Dispose(); $ms.Dispose()
  $script:i++
  $e.HasMorePages = $script:i -lt $script:pdf.PageCount })
$doc.Print()`;

/** Status printer + job (berdasarkan nama dokumen) dari spooler Windows, sebagai JSON. */
const WIN_STATUS_PS = `
$name = $env:CETAKIN_PRINTER
if (-not $name) { Add-Type -AssemblyName System.Drawing; $name = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName }
$p = Get-Printer -Name $name
$j = @(Get-PrintJob -PrinterName $name | Where-Object { $_.DocumentName -eq $env:CETAKIN_TITLE })[0]
@{ printer = "$($p.PrinterStatus)"; pending = [bool]$j; printed = [int]$j.PagesPrinted; job = "$($j.JobStatus)" } | ConvertTo-Json -Compress`;

/** Urutan penting: status spesifik dicek sebelum "Error" yang umum. */
const WIN_ERRORS: [string, string][] = [
  ['Offline', 'Printer offline (cek kabel USB / daya printer)'],
  ['PaperOut', 'Kertas habis (paper out)'],
  ['PaperJam', 'Kertas macet'],
  ['PaperProblem', 'Masalah kertas di printer'],
  ['NoToner', 'Tinta habis'],
  ['DoorOpen', 'Penutup printer terbuka'],
  ['UserIntervention', 'Printer butuh penanganan petugas'],
  ['NotAvailable', 'Printer tidak tersedia'],
  ['Paused', 'Printer dijeda di Windows'],
  ['Blocked', 'Job tertahan di antrean printer'],
  ['Error', 'Printer error'],
];
export function winError(printerStatus: string, jobStatus: string): string | null {
  const flags = `${printerStatus},${jobStatus}`.split(/[,\s]+/);
  return WIN_ERRORS.find(([k]) => flags.includes(k))?.[1] ?? null;
}

/** Windows (PC kiosk dengan printer USB): tanpa aplikasi tambahan, hanya PowerShell bawaan. */
export function windowsSpooler(printer: string | null): Spooler {
  const status = async (title: string) => {
    const s = JSON.parse(await powershell(WIN_STATUS_PS, { CETAKIN_PRINTER: printer ?? '', CETAKIN_TITLE: title })) as {
      printer: string;
      pending: boolean;
      printed: number;
      job: string;
    };
    const err = winError(s.printer, s.job);
    if (err) throw new PrinterError(err);
    return s;
  };
  return {
    async submit(file, color, title) {
      await status(title); // printer siap? (cek sebelum job masuk antrean)
      await powershell(WIN_PRINT_PS, { CETAKIN_FILE: file, CETAKIN_TITLE: title, CETAKIN_PRINTER: printer ?? '', CETAKIN_COLOR: color ? '1' : '0' }, 300_000);
      return title;
    },
    poll: (title) => status(title!),
  };
}
