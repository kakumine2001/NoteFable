package com.kakumine.notefable.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class FindBarFitTest {
    @Test
    fun keepsTheFullCountWhenThereIsRoom() {
        // 量る前（幅 0 以下）と広い画面はいつも通り。
        assertEquals(FindBarFit(showsIcon = true, showsFull = true), findBarFit(room = 0f, icon = 40f, full = 120f, short = 30f))
        assertEquals(FindBarFit(showsIcon = true, showsFull = true), findBarFit(room = 291f, icon = 40f, full = 127f, short = 34f))
    }

    @Test
    fun shortensLongNoResultsTextBeforeSqueezingTheInput() {
        // 320dp：左右 10.4 と行末の 3 ボタンを引いた残り約 179dp。ロシア語の「Ничего не найдено」は 0/0 に縮める。
        val fit = findBarFit(room = 179.2f, icon = 40f, full = 127f, short = 34f)
        assertEquals(FindBarFit(showsIcon = true, showsFull = false), fit)
    }

    @Test
    fun dropsTheSearchIconWhenEvenTheShortCountDoesNotFit() {
        // 4999/5000 はそれ自体が短い表記：入力欄の最低 56dp を残すため検索アイコンを外す。
        assertEquals(FindBarFit(showsIcon = false, showsFull = false), findBarFit(room = 150f, icon = 40f, full = 70f, short = 70f))
        // まだ入力していない（件数なし）ならアイコンは残る。
        assertEquals(FindBarFit(showsIcon = true, showsFull = true), findBarFit(room = 150f, icon = 40f, full = 0f, short = 0f))
    }
}
