/* Makes a big phone photo smaller before it is uploaded (lodging payment pages): a 4 MB
   photo becomes about 500 KB and the reference number stays readable. Small files, and
   anything this browser can't redraw, go through as they are. */
function shrinkIfBig(dataUrl, bytes) {
    if (bytes <= 1024 * 1024) return Promise.resolve(dataUrl);
    return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
            try {
                var scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
                var canvas = document.createElement('canvas');
                canvas.width = Math.round(img.naturalWidth * scale);
                canvas.height = Math.round(img.naturalHeight * scale);
                var ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                var small = canvas.toDataURL('image/jpeg', 0.85);
                resolve(small.length > 100 && small.length < dataUrl.length ? small : dataUrl);
            } catch (e) { resolve(dataUrl); }
        };
        img.onerror = function () { resolve(dataUrl); };
        img.src = dataUrl;
    });
}
