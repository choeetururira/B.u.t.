/*
 * 이미지 자산 (B.U.T. 국제교류활동 마크)
 *  - 브라우저/Apps Script: 빌드(scripts/build.js)가 BUT_Assets 를 미리 넣어 둠
 *  - Node(결과물 생성·테스트): assets/logo-600q.png 를 읽음
 * 마크를 바꾸려면 assets/logo-600q.png 를 교체하고 `npm run build`
 */
var BUT_Assets = (function () {
  if (typeof BUT_ASSETS_INLINE !== 'undefined') return BUT_ASSETS_INLINE;
  var fs = require('fs');
  var path = require('path');
  var file = path.join(__dirname, '../../assets/logo-600q.png');
  return { logo: 'data:image/png;base64,' + fs.readFileSync(file).toString('base64'), logoW: 600, logoH: 596 };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = BUT_Assets;
