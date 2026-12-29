declare module 'qrcode' {
  interface QrCodeToBufferOptions {
    type?: 'png' | 'svg' | 'utf8'
    width?: number
    margin?: number
    errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H'
  }
  const QRCode: {
    toBuffer(text: string, options?: QrCodeToBufferOptions): Promise<Buffer>
  }
  export default QRCode
}
