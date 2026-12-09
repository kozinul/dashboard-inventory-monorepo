import { ShareIcon, MapPinIcon, QrCodeIcon } from "@heroicons/react/24/outline";
import { Asset } from "@/services/assetService";
import { formatIDR } from "@/utils/currency";
import QRCode from 'qrcode';
import JsBarcode from 'jsbarcode';
import Swal from 'sweetalert2';
import { getImageUrl } from '@/utils/imageUtils';

interface AssetHeroProps {
    asset: Asset;
    onEdit: () => void;
    currentLocation?: string;
}

export function AssetHero({ asset, onEdit, currentLocation }: AssetHeroProps) {
    const statusColors: Record<string, string> = {
        active: 'bg-green-500',
        maintenance: 'bg-amber-500',
        retired: 'bg-slate-500',
        rented: 'bg-purple-500',
        event: 'bg-cyan-500',
        storage: 'bg-blue-500',
        assigned: 'bg-indigo-500',
        disposed: 'bg-gray-500',
        broken: 'bg-red-500',
        'request maintenance': 'bg-rose-500',
        pending_delete: 'bg-red-600',
        in_use: 'bg-orange-500'
    };
    const statusClass = statusColors[asset.status] || 'bg-blue-500';

    // Determine main image
    const mainImageRaw = (asset.images && asset.images.length > 0) ? asset.images[0] : null;
    const mainImage = typeof mainImageRaw === 'string' ? mainImageRaw : mainImageRaw?.url;

    const handleGenerateLabel = async () => {
        try {
            // Generate QR Code with Asset ID/URL
            const qrData = `${window.location.origin}/inventory/asset-details/${asset.id || asset._id}`;
            const qrDataUrl = await QRCode.toDataURL(qrData, { width: 300, margin: 2 });

            // Generate Barcode
            const canvas = document.createElement('canvas');
            JsBarcode(canvas, asset.serial || asset.name, {
                format: "CODE128",
                width: 2,
                height: 40,
                displayValue: true
            });
            const barcodeDataUrl = canvas.toDataURL('image/png');

            Swal.fire({
                title: 'Asset Label / QR & Barcode',
                html: `
                    <div class="flex flex-col items-center space-y-4">
                        <div class="flex flex-col items-center p-3 border border-slate-200 dark:border-slate-700 rounded-lg w-full">
                            <span class="text-xs font-semibold mb-2 text-slate-500">QR CODE</span>
                            <img id="swal-qr-img" src="${qrDataUrl}" alt="QR Code" class="w-36 h-36 object-contain mb-2" />
                            <div class="flex gap-2">
                                <button id="btn-download-qr" type="button" class="px-3 py-1 bg-indigo-600 text-white rounded text-xs font-medium hover:bg-indigo-700">Download QR</button>
                                <button id="btn-print-qr" type="button" class="px-3 py-1 bg-slate-600 text-white rounded text-xs font-medium hover:bg-slate-700">Print QR</button>
                            </div>
                        </div>

                        <div class="flex flex-col items-center p-3 border border-slate-200 dark:border-slate-700 rounded-lg w-full">
                            <span class="text-xs font-semibold mb-2 text-slate-500">BARCODE</span>
                            <img id="swal-barcode-img" src="${barcodeDataUrl}" alt="Barcode" class="max-h-16 object-contain mb-2" />
                            <div class="text-xs font-mono text-slate-500 mb-2">${asset.serial || asset.name}</div>
                            <div class="flex gap-2">
                                <button id="btn-download-barcode" type="button" class="px-3 py-1 bg-indigo-600 text-white rounded text-xs font-medium hover:bg-indigo-700">Download Barcode</button>
                                <button id="btn-print-barcode" type="button" class="px-3 py-1 bg-slate-600 text-white rounded text-xs font-medium hover:bg-slate-700">Print Barcode</button>
                            </div>
                        </div>
                    </div>
                `,
                showCloseButton: true,
                showConfirmButton: false,
                didOpen: () => {
                    const downloadFile = (url: string, filename: string) => {
                        const link = document.createElement('a');
                        link.download = filename;
                        link.href = url;
                        document.body.appendChild(link);
                        link.click();
                        document.body.removeChild(link);
                    };

                    const printImage = (url: string, title: string) => {
                        const win = window.open('', '_blank');
                        if (win) {
                            win.document.write(`
                                <html>
                                    <head><title>${title}</title></head>
                                    <body style="text-align: center; padding-top: 40px; font-family: sans-serif;">
                                        <h2>${asset.name}</h2>
                                        <p><b>Serial/Code:</b> ${asset.serial || asset.name}</p>
                                        <img src="${url}" style="max-width: 300px; margin: 20px auto; display: block;" />
                                        <script>
                                            window.onload = function() { window.print(); window.close(); }
                                        </script>
                                    </body>
                                </html>
                            `);
                            win.document.close();
                        }
                    };

                    document.getElementById('btn-download-qr')?.addEventListener('click', () => {
                        downloadFile(qrDataUrl, `qr-${asset.serial || asset.name}.png`);
                    });
                    document.getElementById('btn-print-qr')?.addEventListener('click', () => {
                        printImage(qrDataUrl, 'QR Code - ' + asset.name);
                    });

                    document.getElementById('btn-download-barcode')?.addEventListener('click', () => {
                        downloadFile(barcodeDataUrl, `barcode-${asset.serial || asset.name}.png`);
                    });
                    document.getElementById('btn-print-barcode')?.addEventListener('click', () => {
                        printImage(barcodeDataUrl, 'Barcode - ' + asset.name);
                    });
                }
            });
        } catch (error) {
            console.error('Label Generation Failed', error);
            Swal.fire('Error', 'Failed to generate Asset Label', 'error');
        }
    };

    return (
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left: Main Photo */}
            <div className="lg:col-span-1 h-72 rounded-xl overflow-hidden bg-slate-200 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 group relative">
                <div className="absolute top-4 left-4 z-10">
                    <span className={`px-3 py-1 text-white text-[10px] font-bold rounded-full uppercase tracking-wider flex items-center gap-1.5 ${statusClass}`}>
                        <span className={`w-1.5 h-1.5 bg-white rounded-full ${asset.status === 'active' ? 'animate-pulse' : ''}`}></span>
                        {asset.status}
                    </span>
                </div>
                {mainImage ? (
                    <img
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110"
                        alt={asset.name}
                        src={getImageUrl(mainImage)}
                    />
                ) : (
                    <div className="w-full h-full flex items-center justify-center text-slate-400">
                        <span className="material-symbols-outlined text-6xl">image_not_supported</span>
                    </div>
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent flex items-end p-4 opacity-0 group-hover:opacity-100 transition-opacity">
                    <button
                        onClick={() => {
                            if (mainImage) {
                                Swal.fire({
                                    imageUrl: getImageUrl(mainImage),
                                    imageAlt: asset.name,
                                    width: 'auto',
                                    showConfirmButton: false,
                                    showCloseButton: true,
                                    background: 'transparent',
                                    backdrop: 'rgba(0,0,0,0.9)',
                                    customClass: {
                                        image: 'max-h-[85vh] max-w-[90vw] object-contain rounded-lg',
                                        popup: 'p-0 bg-transparent'
                                    }
                                });
                            }
                        }}
                        className="bg-white/20 backdrop-blur-md text-white px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-2 hover:bg-white/30 transition-colors">
                        <span className="material-symbols-outlined text-sm">zoom_in</span> View Fullscreen
                    </button>
                </div>
            </div>

            {/* Right: Technical Details Card */}
            <div className="lg:col-span-2 bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 p-6 flex flex-col justify-between shadow-sm">
                <div className="space-y-4">
                    <div className="flex justify-between items-start">
                        <div>
                            <h2 className="text-3xl font-black text-slate-900 dark:text-white tracking-tight">{asset.name}</h2>
                            {asset.alias && <p className="text-indigo-500 dark:text-indigo-400 text-sm font-semibold" title={`Alias: ${asset.alias}`}>{asset.alias}</p>}
                            <p className="text-primary font-mono text-sm font-bold mt-1">{asset.serial}</p>
                        </div>
                        <div className="flex gap-2">
                            <button
                                onClick={onEdit}
                                className="flex items-center gap-2 px-4 py-2 bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg text-sm font-bold transition-all hover:bg-slate-200 dark:hover:bg-slate-600"
                            >
                                <ShareIcon className="w-[18px] h-[18px]" /> Edit
                            </button>
                            <button
                                onClick={handleGenerateLabel}
                                className="flex items-center gap-2 px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold transition-all hover:shadow-lg hover:shadow-primary/30"
                            >
                                <QrCodeIcon className="w-[18px] h-[18px]" /> Label
                            </button>
                        </div>
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 py-4 border-y border-slate-100 dark:border-slate-700/50">
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Category</p>
                            <p className="text-sm font-medium dark:text-slate-200">{asset.category}</p>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Building</p>
                            <p className="text-sm font-medium dark:text-slate-200">{asset.building || '-'}</p>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Floor / Room</p>
                            <p className="text-sm font-medium dark:text-slate-200">
                                {asset.locationDetail || '-'}
                            </p>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Current Location</p>
                            <div className="flex items-center gap-1">
                                <MapPinIcon className="w-4 h-4 text-emerald-500 shrink-0" />
                                <p className="text-sm font-medium dark:text-slate-200">
                                    {currentLocation && currentLocation !== 'Unassigned' && currentLocation !== 'Unknown'
                                        ? currentLocation
                                        : `${asset.department || 'General'} Warehouse`}
                                </p>
                            </div>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Purchased Date</p>
                            <p className="text-sm font-medium dark:text-slate-200">{asset.purchaseDate ? new Date(asset.purchaseDate).toLocaleDateString() : 'N/A'}</p>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Department</p>
                            <p className="text-sm font-medium dark:text-slate-200">{asset.department || 'N/A'}</p>
                        </div>
                        <div>
                            <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Value</p>
                            <div className="flex items-center gap-1.5">
                                <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                                <p className="text-sm font-medium dark:text-slate-200">{formatIDR(asset.value)}</p>
                            </div>
                        </div>
                        {asset.parentAssetId && (
                            <div className="col-span-2 md:col-span-4 mt-4 pt-4 border-t border-slate-100 dark:border-slate-700/50">
                                <p className="text-[10px] text-slate-500 font-bold uppercase mb-1">Parent Asset</p>
                                <div className="flex items-center gap-2">
                                    <span className="material-symbols-outlined text-primary text-sm">precision_manufacturing</span>
                                    <a href={`/inventory/asset-details/${typeof asset.parentAssetId === 'string' ? asset.parentAssetId : asset.parentAssetId._id}`} className="text-sm font-bold text-primary hover:underline">
                                        {typeof asset.parentAssetId === 'object' ? (asset.parentAssetId.alias || asset.parentAssetId.name) : 'View Parent'}
                                    </a>
                                </div>
                            </div>
                        )}
                        {asset.status === 'broken' && asset.brokenReason && (
                            <div className="col-span-2 md:col-span-4 mt-2 pt-3 border-t border-red-100 dark:border-red-900/30">
                                <p className="text-[10px] text-red-500 font-bold uppercase mb-1 flex items-center gap-1">
                                    <span className="material-symbols-outlined text-sm">warning</span> Keterangan Broken
                                </p>
                                <p className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">{asset.brokenReason}</p>
                            </div>
                        )}
                    </div>
                </div>
                <div className="pt-4 flex items-center justify-between">
                    <div className="flex -space-x-2">
                        {/* Placeholder for user avatars, maybe implement later if we track users */}
                        <div className="w-8 h-8 rounded-full border-2 border-white dark:border-slate-800 bg-slate-100 dark:bg-slate-700 flex items-center justify-center text-xs text-slate-500">?</div>
                    </div>
                    <p className="text-xs text-slate-400">
                        Last updated on <span className="text-slate-700 dark:text-slate-200 font-medium">{asset.updatedAt ? new Date(asset.updatedAt).toLocaleDateString() : 'Unknown'}</span>
                    </p>
                </div>
            </div>
        </section>
    );
}
