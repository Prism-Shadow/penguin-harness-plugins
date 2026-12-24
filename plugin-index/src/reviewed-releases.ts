/**
 * Entries with a package-specific notice instead of a license for the entire archive.
 * Review applies to one immutable source, archive and notice per name and version.
 */
const upstream = "https://github.com/Prism-Shadow/penguin-harness-apps";

function release(
  slug: string,
  version: string,
  integrity: string,
  commit: string,
  tag: string,
  notice: string,
) {
  return [
    `@penguinharness/${slug}@${version}`,
    {
      license: `SEE LICENSE IN ${notice}`,
      repository: `${upstream}/tree/${commit}/plugins/${slug}`,
      homepage: `${upstream}/blob/${commit}/plugins/${slug}/${notice}`,
      archive: `${upstream}/releases/download/${tag}/${slug}-${version}.tgz`,
      integrity,
    },
  ] as const;
}

function bazhu(slug: string, version: string, integrity: string) {
  return release(
    slug,
    version,
    integrity,
    "b3c30f24bed388ad569b037065dcd672e48c4c05",
    "v2026.12.16",
    "NOTICE.md",
  );
}

const releases = new Map<string, ReturnType<typeof release>[1]>([
  release(
    "harbor-pulse",
    "1.4.0",
    "sha512-8OJACnTm3QverTgT4NNbrEw4D760/C6SBhsD61Fr4Z5lNxthl0LqZ4aq2BuU8k4wEI8NDgcCexH5ScvEHgYSGA==",
    "3d0ada9e67abf495ea3c47ea2835c0644d671444",
    "v2026.11.23-rc.5",
    "THIRD-PARTY-NOTICES.txt",
  ),
  bazhu(
    "bazhu-banana-yard",
    "0.1.0-rc.3",
    "sha512-HGlZIm6Xg5qAZUdtNW9GTsEbGpmPomQEGob67tm6VVAXEJf3mL0X9RxDWScGrWywsS0X6inizs/n3MrSFaWFRA==",
  ),
  bazhu(
    "bazhu-cloud-voyage",
    "0.1.0-rc.3",
    "sha512-U4LDX7dNiHU3cBBjPzezClG/uffGtPfSkTAxGrS47Dh676YomfTQB59mXIi5rEWOGfcKKQrr81uyna+o8bCMCQ==",
  ),
  bazhu(
    "bazhu-dryfall",
    "0.1.0-rc.3",
    "sha512-3AasX9VOArVUAkfZQS2+Q9xAmV6UdgQERIq4zn9VzOt0i/jWvyh465zDErSGFtGhNHM+7D5tNl34u9c7svDXxw==",
  ),
  bazhu(
    "bazhu-dustfall",
    "0.1.0-rc.3",
    "sha512-W9rEbOPXkTApJuXcemewWwiZ94InXaYuE97GdQJVF0jbadr534EMolbmRoJuVFeHL1supPH6eaLj6VcbNvNdyw==",
  ),
  bazhu(
    "bazhu-musa",
    "0.1.0-rc.3",
    "sha512-uIjO6DmQYGGZLyhKVHDX9E6n6QZMF3+3u20unTqlcZUX0FZ1DbePTdEXV6lsitbBL2t6/jhG8T8OQFCcF3qtCg==",
  ),
  bazhu(
    "bazhu-northern-tour",
    "0.1.0-rc.4",
    "sha512-QuskOO9qkpCr4ShewKq4MLU20ctJlwN68wxRsQLMZgLeqJcH1CQ/HhdWTxkr1kEY4JJNuCrAYZGSCKRaaZE+jg==",
  ),
  bazhu(
    "bazhu-pelican-svg",
    "0.1.0-rc.3",
    "sha512-OHISUHd1EKW2yzXiFDZ7w2H2v43oaouckFkF3i92iK8T8PdLcngrGbK01rmutyXzFpab9FZOpC1w+TQXodJHdw==",
  ),
  bazhu(
    "bazhu-petal-tide",
    "0.1.0-rc.3",
    "sha512-DMPVkvLk4IzGdMaKkBKyTNMQRnZOD5i4Cv1/wtjhizIlCfME94C82l+qCQKAliZgDx/GAtwRk3esNALyIl6PsQ==",
  ),
  bazhu(
    "bazhu-sea-breeze",
    "0.1.0-rc.3",
    "sha512-c/xogXB+o/ie9U5VsN72cEmLbbRrszHx8G5pbVOiDadkCNHqP1x/qgzTfnIBDiYX0QfrAtZU9UpQ1QmPto5CmQ==",
  ),
  bazhu(
    "bazhu-sunchaser",
    "0.1.0-rc.3",
    "sha512-3QfkAjoLHJKHMsx3HpJO8YECIQ0EaoAuiJ1hp/VpRCy1y4qVwG9KHKG/fsx99nsTVqzWnP4Or/Ql4JbluBq0hQ==",
  ),
  bazhu(
    "bazhu-tide-rider",
    "0.1.0-rc.3",
    "sha512-iagG5A1MU3yuFl4uVZBLTVe6jsv5UzaGODLzQqW98IDQv0l3Xnk4irB4VBwzrCi/Z8mHzNNCf1iUANj4uln0cw==",
  ),
  bazhu(
    "bazhu-trackshift",
    "0.1.0-rc.3",
    "sha512-PTTMadTTzH1Vs/7l18lVBNDpSnCeQpP2yVIc0sIwVolmdm+l4vADQp1iiX+TZpmpDoaSXG1W/bXy+0twzEmnXw==",
  ),
  bazhu(
    "bazhu-undertow",
    "0.1.0-rc.3",
    "sha512-LTPXRYEdFCoTyHFKztmdoYIw1hqPnQk41Rv02FNQgdjJR3OoR/TO9zUzRmiZwgs1l/Bsx/YsDYSwwg500vA5tg==",
  ),
]);

export function reviewedRelease(name: string, version: string) {
  return releases.get(`${name}@${version}`);
}
