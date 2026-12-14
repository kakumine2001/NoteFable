// Keep the plane and its dashed trail on the same curve, in the illustration's coordinates.
const flight = "M264 263 C152 236 178 150 269 118 C418 70 358 13 314 50 C270 87 314 123 398 91 S521 52 565 65 Q600 81 638 58";

export function LandingQuill() {
  return (
    <svg className="tl-illustration" viewBox="0 0 920 613" fill="none" stroke="currentColor"
      strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <defs>
        <mask id="tl-flight-mask">
          <path className="tl-flight-trace" d={flight} pathLength="1" stroke="white" strokeWidth="18" />
        </mask>
      </defs>
      <path d={flight} stroke="var(--tl-sky)" strokeDasharray="11 14" mask="url(#tl-flight-mask)" />
      <g className="tl-plane" style={{ offsetPath: `path("${flight}")` }}>
        <g className="tl-plane-wings" fill="var(--tl-paper)" strokeWidth="5.5">
          <path d="M-49-12 Q-6-23 51-31 L7 33 -12 10 -31 29 -24 2 Z" />
          <path d="M-24 2 51-31 M-31 29 -6 18" />
        </g>
      </g>

      <g className="tl-reader">
        <path fill="var(--tl-quill)" strokeWidth="13" d="M324 320 C368 300 331 187 391 149 Q423 127 492 139 C548 157 588 221 582 337 L452 418 Z" />
        <path fill="var(--tl-paper)" stroke="none" opacity=".42" d="M334 322 C374 291 342 189 395 155 Q426 134 484 145 C373 153 389 237 370 339 Z" />
        <path fill="#ff8024" strokeWidth="13" d="M492 139 C533 152 574 190 587 229 C539 245 487 222 492 139 Z" />
        <g className="tl-gaze">
          <g className="tl-eyes" fill="currentColor" stroke="none">
            <rect x="421" y="267" width="21" height="41" rx="10.5" />
            <rect x="488" y="267" width="21" height="41" rx="10.5" />
          </g>
        </g>
      </g>

      <g fill="var(--tl-paper)">
        <path strokeWidth="2" d="M116 581 137 565 M133 581 154 565 M151 581 172 565 M170 581 191 565 M189 581 210 565 M208 581 229 565 M227 581 248 565 M657 581 678 565 M676 581 697 565 M695 581 716 565 M714 581 735 565 M733 581 754 565 M752 581 773 565 M771 581 792 565" />
        <path strokeWidth="9" d="M67 537 Q46 571 76 571 C154 570 304 555 396 573 Q402 586 426 585 Q450 585 457 573 C550 553 732 565 836 571 Q865 573 845 538 L704 385 450 466 215 376 Z" />
        <path d="M200 340 Q126 417 63 538 Q56 556 91 553 C213 546 341 541 396 560 Q423 577 454 561 C551 531 739 548 829 553 Q858 556 850 537 Q787 425 712 345 L692 366 450 490 218 367 Z" />
        <path d="M426 568 C369 525 200 527 95 537 Q76 539 83 525 Q146 393 211 329 C256 317 421 333 450 378 Q563 342 702 334 Q761 401 826 522 Q835 536 809 533 C646 520 537 510 426 568 Z" />
        <path d="M450 378 C509 312 619 336 651 274 C697 360 676 478 581 515 C530 535 469 537 426 568" />
      </g>
      <path strokeWidth="4" d="M450 378 Q431 435 427 498 M425 537 426 558" />
      <path strokeWidth="5.5" d="M470 402 C510 381 554 379 597 372 M467 428 C509 407 568 406 633 395 M462 493 C493 476 507 481 532 478 S567 467 605 472" />
      <path className="tl-book-mark" d="M471 457 Q525 436 619 437" stroke="var(--tl-sun)" strokeWidth="21" pathLength="1" />

      <g strokeWidth="7" fill="var(--tl-paper)">
        <path d="M119 422 Q99 414 117 385 Q127 367 146 377 L370 470 422 519 347 515 Z" />
        <path fill="var(--tl-sky)" d="M164 440 Q158 415 187 394 L370 470 422 519 347 515 Z" />
        <path strokeWidth="5" d="M137 430 Q135 405 159 383 M150 434 Q148 408 174 388 M168 414 350 488" />
        <path fill="#ffebc6" d="M347 515 Q342 507 352 501 Q338 483 361 481 Q359 469 374 474 L422 519 Z" />
        <path fill="currentColor" d="M395 516 Q391 505 402 501 L422 519 Z" />
      </g>
    </svg>
  );
}
