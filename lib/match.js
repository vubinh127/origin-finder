// Decides whether two images are the same photo, even when one is a different crop,
// a resized/recompressed copy, a video frame, a screenshot with app UI around it,
// a mirrored (flipped left-right) copy, or a copy with small parts edited (added hat, logo...).
//
// Method: ORB keypoints + descriptor matching, then RANSAC fits a similarity transform
// (scale + rotation + shift). Copies of one photo share many geometrically consistent
// matches; different photos of the same subject (other shots of a landmark) do not.
import sharp from 'sharp';
import cvModule from '@techstark/opencv-js';

const WORK_SIZE = 480;        // longest side used for feature detection
const ORB_FEATURES = 1500;
const RATIO_TEST = 0.8;       // Lowe's ratio test
const RANSAC_REPROJ = 6;      // px at WORK_SIZE

// Tested: true copies score ~400-500 inliers at ~0.9 ratio; other photos of the same
// landmark (repetitive facades) reach ~40 inliers at ~0.5.
export const MIN_INLIERS = 60;
export const MIN_INLIER_RATIO = 0.6;

let cvPromise;
async function getCv() {
  if (!cvPromise) {
    cvPromise = (async () => {
      let cv = await cvModule;
      if (!cv.Mat) await new Promise((resolve) => { cv.onRuntimeInitialized = resolve; });
      return cv;
    })();
  }
  return cvPromise;
}

async function toGray(input, mirror = false) {
  let img = sharp(input, { failOn: 'none' }).rotate();
  if (mirror) img = img.flop();
  const { data, info } = await img
    .flatten({ background: '#fff' })
    .grayscale()
    .resize(WORK_SIZE, WORK_SIZE, { fit: 'inside', withoutEnlargement: false })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

/**
 * Extract features once per image; reuse the result for many comparisons.
 * With { mirror: true } also extracts features of the left-right flipped image, so that
 * compare() can recognise copies that were mirrored (ORB features are not mirror-invariant).
 */
export async function prepare(input, { mirror = false } = {}) {
  const prep = await extract(input, false);
  if (mirror) prep.mirror = await extract(input, true);
  return prep;
}

async function extract(input, mirror) {
  const cv = await getCv();
  const g = await toGray(input, mirror);
  const mat = cv.matFromArray(g.h, g.w, cv.CV_8UC1, g.data);
  const orb = new cv.ORB(ORB_FEATURES);
  const kp = new cv.KeyPointVector();
  const des = new cv.Mat();
  const noMask = new cv.Mat();
  try {
    orb.detectAndCompute(mat, noMask, kp, des);
    const points = [];
    for (let i = 0; i < kp.size(); i++) { const p = kp.get(i).pt; points.push([p.x, p.y]); }
    return { points, des: des.clone(), count: points.length };
  } finally {
    mat.delete(); orb.delete(); kp.delete(); des.delete(); noMask.delete();
  }
}

/** Free OpenCV memory held by a prepared image. */
export function release(prep) {
  try { prep?.des?.delete(); } catch { /* already freed */ }
  if (prep?.mirror) release(prep.mirror);
}

/**
 * Returns { inliers, ratio, same, mirrored } describing how well B matches A geometrically.
 * If A was prepared with { mirror: true }, B is also tried against the flipped A.
 */
export async function compare(a, b) {
  const direct = await compareOne(a, b);
  if (direct.same || !a.mirror) return direct;
  const flipped = await compareOne(a.mirror, b);
  return flipped.same ? { ...flipped, mirrored: true } : direct;
}

async function compareOne(a, b) {
  const cv = await getCv();
  const result = { inliers: 0, ratio: 0, same: false, mirrored: false };
  if (a.count < 10 || b.count < 10) return result;

  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const knn = new cv.DMatchVectorVector();
  try {
    matcher.knnMatch(a.des, b.des, knn, 2);
    const src = [], dst = [];
    for (let i = 0; i < knn.size(); i++) {
      const pair = knn.get(i);
      if (pair.size() < 2) continue;
      const m = pair.get(0), n = pair.get(1);
      if (m.distance < RATIO_TEST * n.distance) {
        src.push(...a.points[m.queryIdx]);
        dst.push(...b.points[m.trainIdx]);
      }
    }
    const good = src.length / 2;
    if (good < 8) return result;

    const srcMat = cv.matFromArray(good, 1, cv.CV_32FC2, src);
    const dstMat = cv.matFromArray(good, 1, cv.CV_32FC2, dst);
    const inlierMask = new cv.Mat();
    try {
      const M = cv.estimateAffine2D(srcMat, dstMat, inlierMask, cv.RANSAC, RANSAC_REPROJ);
      let inliers = 0;
      for (let i = 0; i < inlierMask.rows; i++) if (inlierMask.data[i]) inliers++;
      // A copy/crop of the same photo is a uniform scale + small rotation.
      // Reject skewed or absurdly scaled transforms that RANSAC can fit to noise.
      let scaleOk = false;
      if (M && !M.empty()) {
        const a = M.doubleAt(0, 0), b = M.doubleAt(0, 1), c = M.doubleAt(1, 0), d = M.doubleAt(1, 1);
        const sx = Math.hypot(a, c), sy = Math.hypot(b, d);
        const shear = Math.abs(a * b + c * d) / (sx * sy || 1);
        scaleOk = sx > 0.2 && sx < 5 && Math.abs(Math.log(sx / sy)) < 0.15 && shear < 0.15 && a * d - b * c > 0;
        M.delete();
      }
      result.inliers = inliers;
      result.ratio = inliers / good;
      result.same = scaleOk && inliers >= MIN_INLIERS && result.ratio >= MIN_INLIER_RATIO;
      return result;
    } finally {
      srcMat.delete(); dstMat.delete(); inlierMask.delete();
    }
  } finally {
    matcher.delete(); knn.delete();
  }
}
