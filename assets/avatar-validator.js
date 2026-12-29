/**
 * Bộ kiểm định bắt buộc Ảnh Avatar Chân Dung Rõ Gương Mặt (GEMS · LIMES)
 * - Chặn ảnh quá nhỏ (<240px), ảnh dải hẹp/méo tỷ lệ, ảnh mờ nhòe, quá tối/cháy sáng,
 *   ảnh chụp phong cảnh/tài liệu hoặc ảnh không rõ gương mặt.
 * - Tự động cắt vuông 1:1 (800x800) căn giữa theo khuôn mặt để hiển thị chuẩn khít vòng nguyệt quế.
 */
(function (global) {
  function loadFileAsImage(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//i.test(file.type || '')) {
        return reject(new Error('Vui lòng chọn tệp hình ảnh hợp lệ (JPG, PNG, WEBP).'));
      }
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Không thể đọc tệp ảnh này. Vui lòng chọn ảnh khác.'));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('Lỗi đọc tệp ảnh từ thiết bị.'));
      reader.readAsDataURL(file);
    });
  }

  function analyzeImageMetrics(img) {
    const size = 160;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;

    // Vùng trung tâm khuôn mặt: X [20%..80%], Y [10%..78%]
    const x0 = Math.floor(size * 0.20), x1 = Math.floor(size * 0.80);
    const y0 = Math.floor(size * 0.10), y1 = Math.floor(size * 0.78);

    let lumaSum = 0, skinCount = 0, totalCenter = 0;
    const gray = new Float32Array(size * size);

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = (y * size + x) * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        gray[y * size + x] = luma;

        if (x >= x0 && x < x1 && y >= y0 && y < y1) {
          lumaSum += luma;
          totalCenter++;
          // YCbCr skin-tone range (robust across lighting & Asian/global skin tones)
          const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
          if (r > 60 && g > 35 && b > 20 && r > b && cb >= 75 && cb <= 132 && cr >= 130 && cr <= 178) {
            skinCount++;
          }
        }
      }
    }

    // Laplacian variance trong vùng trung tâm để đo độ nét
    let lapSum = 0, lapSqSum = 0, lapN = 0;
    for (let y = y0 + 1; y < y1 - 1; y++) {
      for (let x = x0 + 1; x < x1 - 1; x++) {
        const p = y * size + x;
        const lap = -4 * gray[p] + gray[p - 1] + gray[p + 1] + gray[p - size] + gray[p + size];
        lapSum += lap;
        lapSqSum += lap * lap;
        lapN++;
      }
    }
    const lapMean = lapSum / Math.max(1, lapN);
    const sharpness = (lapSqSum / Math.max(1, lapN)) - lapMean * lapMean;

    return {
      avgLuma: lumaSum / Math.max(1, totalCenter),
      skinRatio: skinCount / Math.max(1, totalCenter),
      sharpness: sharpness
    };
  }

  async function detectFaceIfSupported(img) {
    if (typeof global.FaceDetector !== 'function') return { supported: false, faces: [] };
    try {
      const detector = new global.FaceDetector({ fastMode: false, maxDetectedFaces: 5 });
      const faces = await detector.detect(img);
      return { supported: true, faces: faces || [] };
    } catch (_) {
      return { supported: false, faces: [] };
    }
  }

  function cropSquareAvatarDataUrl(img, faceBox, outSize, quality) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    let side = Math.min(w, h);
    let sx = (w - side) / 2;
    let sy = (h - side) / 2;

    if (faceBox) {
      // Căn vuông theo tâm khuôn mặt (lấy rộng ra ~2.2 lần chiều cao mặt để thấy rõ đầu & vai)
      const fCx = faceBox.x + faceBox.width / 2;
      const fCy = faceBox.y + faceBox.height * 0.48;
      side = Math.min(w, h, Math.max(faceBox.width, faceBox.height) * 2.35);
      side = Math.max(side, Math.min(w, h) * 0.65);
      sx = Math.max(0, Math.min(w - side, fCx - side / 2));
      sy = Math.max(0, Math.min(h - side, fCy - side * 0.44));
    } else {
      // Ưu tiên phần trên nhẹ để không cắt đầu với ảnh đứng
      sy = Math.max(0, Math.min(h - side, (h - side) * 0.22));
    }

    const c = document.createElement('canvas');
    c.width = outSize;
    c.height = outSize;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outSize, outSize);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, outSize, outSize);
    return c.toDataURL('image/jpeg', quality || 0.88);
  }

  async function validateAndPrepareAvatar(file, outSize) {
    const img = await loadFileAsImage(file);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;

    // 1. Kích thước tối thiểu
    if (w < 240 || h < 240) {
      return {
        ok: false,
        reason: `Ảnh quá nhỏ (${w}×${h}px). Vui lòng chọn ảnh chân dung rõ nét có kích thước tối thiểu 240×240px.`
      };
    }

    // 2. Tỷ lệ khung hình chuẩn avatar (chặn ảnh cắt dải ngang/dọc bị méo)
    const ratio = w / h;
    if (ratio < 0.55 || ratio > 1.85) {
      return {
        ok: false,
        reason: 'Ảnh bị cắt dải ngang/dọc không đúng chuẩn ảnh chân dung avatar. Vui lòng chọn ảnh vuông hoặc ảnh chân dung đứng/ngang cân đối, rõ trọn gương mặt.'
      };
    }

    // 3. Độ sáng & độ nét
    const metrics = analyzeImageMetrics(img);
    if (metrics.avgLuma < 32) {
      return { ok: false, reason: 'Ảnh quá tối, không nhìn rõ gương mặt. Vui lòng chọn ảnh chân dung đủ ánh sáng.' };
    }
    if (metrics.avgLuma > 244) {
      return { ok: false, reason: 'Ảnh quá chói/trắng xóa, không rõ gương mặt. Vui lòng chọn ảnh chân dung rõ nét.' };
    }
    if (metrics.sharpness < 18) {
      return { ok: false, reason: 'Ảnh bị mờ nhòe, không đạt chuẩn in Thư Chúc Mừng. Vui lòng chọn ảnh rõ nét gương mặt.' };
    }

    // 4. Nhận diện khuôn mặt thật (FaceDetector nếu hỗ trợ + fallback nhận diện chân dung)
    const faceRes = await detectFaceIfSupported(img);
    let mainFace = null;

    if (faceRes.supported) {
      if (!faceRes.faces.length) {
        return {
          ok: false,
          reason: 'Không nhận diện được gương mặt rõ ràng trong ảnh. Vui lòng chọn ảnh avatar chân dung chụp chính diện, rõ trọn khuôn mặt.'
        };
      }
      if (faceRes.faces.length > 2) {
        return {
          ok: false,
          reason: 'Ảnh có quá nhiều người. Vui lòng chọn ảnh chân dung cá nhân 1 người rõ gương mặt.'
        };
      }
      // Chọn khuôn mặt lớn nhất
      mainFace = faceRes.faces
        .map(f => f.boundingBox)
        .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];

      if (mainFace.width < w * 0.13 || mainFace.height < h * 0.13) {
        return {
          ok: false,
          reason: 'Gương mặt trong ảnh quá nhỏ hoặc đứng quá xa. Vui lòng chọn ảnh chụp cận chân dung rõ mặt.'
        };
      }
    } else {
      // Fallback chuẩn cho trình duyệt không có FaceDetector
      if (metrics.skinRatio < 0.055 || metrics.skinRatio > 0.88) {
        return {
          ok: false,
          reason: 'Ảnh không đúng chuẩn ảnh chân dung rõ gương mặt (hệ thống không nhận diện được khuôn mặt ở vùng trung tâm). Vui lòng chọn ảnh chân dung chụp chính diện, rõ mặt.'
        };
      }
    }

    const squareDataUrl = cropSquareAvatarDataUrl(img, mainFace, outSize || 800, 0.88);
    return {
      ok: true,
      dataUrl: squareDataUrl,
      width: w,
      height: h,
      faceDetected: Boolean(mainFace)
    };
  }

  global.GEMS_AVATAR_VALIDATOR = {
    validateAndPrepareAvatar: validateAndPrepareAvatar
  };
})(window);
