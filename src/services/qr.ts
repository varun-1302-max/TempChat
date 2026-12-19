/**
 * Local Offline QR Code Generator (SVG data URI)
 * Generates scannable QR codes entirely in-browser with zero external network calls.
 */
import QRCode from 'qrcode';

export function generateQrSvgUri(text: string, margin = 2): string {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const viewSize = size + margin * 2;
  const paths: string[] = [];

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.modules.get(row, col)) {
        paths.push(`M${col + margin},${row + margin}h1v1h-1z`);
      }
    }
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${paths.join('')}" fill="#0f1419"/>` +
    `</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
