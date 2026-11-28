"""Run with Python Playwright and its installed Chromium: python scripts/test-browser-doses.py"""

from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


def masses(page):
    values = page.locator("#paintSlidersContainer input").evaluate_all(
        "(inputs) => inputs.filter(s => +s.value > 0).map(s => [s.dataset.paint, s.value])"
    )
    return {code: Decimal(value) for code, value in values}


def exported_recipe(page):
    with page.expect_download() as download:
        page.locator("#exportRecipeBtn").click()
    with TemporaryDirectory() as directory:
        path = Path(directory) / "recipe.txt"
        download.value.save_as(path)
        return path.read_text(encoding="utf-8")


def test_workflow():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        # Run the unmodified application with its optional CDN resources unavailable.
        page.route("https://**/*", lambda route: route.abort())
        page.goto((Path(__file__).resolve().parents[1] / "index.html").as_uri())
        select = page.locator("#ralSelect")
        volume = page.locator("#volumeSelect")
        assert select.input_value() == "RAL 1021"
        assert select.locator("option").count() == 194  # 193 mixable targets and one prompt
        assert select.locator('option[value=""]').is_disabled()
        assert page.locator("#targetColorArea #currentHex").count() == 1
        page.locator(".lang-btn[data-lang=ja]").click()
        assert page.locator("#currentColorName").inner_text() == "菜の花色"
        page.locator("#ralSearch").fill("クリーム色")
        page.locator("#searchSuggestions [data-ral='RAL 9001']").click()
        assert select.input_value() == "RAL 9001"
        assert page.locator("#currentColorName").inner_text() == "クリーム色"
        page.locator(".lang-btn[data-lang=zh]").click()

        pending = page.locator("#includePendingPurchase")
        assert not pending.is_checked()
        select.select_option("RAL 6010")
        page.locator("#generateRecipeBtn").click()
        candidates = page.locator("[data-candidate-id]")
        assert candidates.count() in (3, 4)
        assert candidates.first.get_attribute("data-candidate-id") == "reviewed"
        assert page.locator("#simulationReview").is_visible()
        select.evaluate("s => { s.value=''; s.dispatchEvent(new Event('change')); }")
        assert select.input_value() == page.locator("#currentRalCode").inner_text() == "RAL 6010"
        assert page.locator("#mixedColorArea").evaluate(
            "area => area.style.backgroundColor === 'rgb(' + document.querySelector('#mixedHex').textContent"
            ".slice(1).match(/../g).map(x => parseInt(x, 16)).join(', ') + ')'"
        )
        for button in candidates.all():
            button.click()
            assert "G36" not in masses(page)
        pending.check()
        assert candidates.count() == 3
        assert page.locator("#simulationReview").is_hidden()
        proxy_recipes = []
        for button in candidates.all():
            button.click()
            proxy_recipes.append(masses(page))
        assert any("G36" in recipe for recipe in proxy_recipes)
        pending.uncheck()
        assert "G36" not in masses(page)

        # Pick a real candidate with a half g/L dose, which needs three decimals at 50 mL.
        for target in ("RAL 1021", "RAL 1000", "RAL 5005", "RAL 9010"):
            select.select_option(target)
            page.locator("#generateRecipeBtn").click()
            for button in candidates.all():
                button.click()
                original = masses(page)
                if any(dose % 1 for dose in original.values()):
                    break
            else:
                continue
            break
        else:
            raise AssertionError("No half-grid dose in representative targets")

        candidate_de = page.locator("[data-candidate-id][aria-pressed=true]").get_attribute("data-candidate-de")
        volume.select_option("50ml")
        assert page.locator("#selectedDE").inner_text() == candidate_de
        page.locator("#modelDetails > summary").click()
        note = page.locator("#simulationNote").inner_text()
        assert f"黑底两遍dE2000={candidate_de}，" in note, (candidate_de, note, original)
        expected = {code: dose / 20 for code, dose in original.items()}
        assert masses(page) == expected
        assert Decimal(page.locator("#totalPigmentWeight").inner_text().rstrip("g")) == sum(expected.values())
        page.locator("#manualDetails > summary").click()
        for language in ("en", "ja", "zh"):
            page.locator(f".lang-btn[data-lang='{language}']").click()
            text = exported_recipe(page)
            assert "50 mL" in text and "106.00 g/L" in text
            if language != "zh":
                assert all(term not in text for term in ("光谱参考", "供应商别名", "色浆", "基料容量"))
            assert "P:B" not in text
            lab_origin = {"zh": "历史图片", "ja": "過去の画像", "en": "historical images"}[language]
            assert lab_origin in text
            assert lab_origin in page.locator("[data-i18n='disclaimer_text']").inner_text()
            estimate = {"zh": "估计", "en": "estimated", "ja": "推定"}[language]
            for code in ("073", "W064", "G36"):
                assert estimate in page.locator(f"#source{code}").inner_text()
            assert "DPP Red D3GD 500" in text
            assert "DPP Red D3GD 500" in page.locator("#sourceR254D").inner_text()
            assert masses(page) == expected
            for code, dose in expected.items():
                shown = page.locator(f"#value{code}").inner_text().split("g")[0]
                assert Decimal(shown) == dose
                assert f"({code}): {shown}g" in text
        volume.select_option("1l")
        assert masses(page) == original

        # Fine-tuning a generated candidate retains the edit on a target with a preset.
        select.select_option("RAL 1021")
        page.locator("#generateRecipeBtn").click()
        before = masses(page)
        page.locator("#addFormulaBtn").click()
        adjusted = masses(page)
        assert adjusted == {code: dose * Decimal("1.05") for code, dose in before.items()}
        volume.select_option("5l")
        assert masses(page) == {code: dose * 5 for code, dose in adjusted.items()}
        assert candidates.count() == 0
        for language, source in (("en", "Manual recipe"), ("ja", "手動配合"), ("zh", "手动配方")):
            page.locator(f".lang-btn[data-lang='{language}']").click()
            text = exported_recipe(page)
            assert source in text and "111.30 g/L" in text and "5 L" in text
            assert "106g/L" not in text and "P:B" not in text

        page.locator("#resetFormulaBtn").click()
        volume.select_option("20l")
        assert masses(page) == {}
        assert page.locator("#mixedHex").inner_text() == "—"
        assert page.locator("#copyRecipeBtn").is_disabled() and page.locator("#exportRecipeBtn").is_disabled()
        page.locator("#sliderW064").fill("0.01")
        assert page.locator("#exportRecipeBtn").is_enabled() and page.locator("#copyRecipeBtn").is_enabled()
        page.locator("#sliderG36").fill("1")
        assert "含待采购色浆，仅供模拟" in exported_recipe(page)
        volume.select_option("50ml")
        assert masses(page) == {"W064": Decimal("0.000025"), "G36": Decimal("0.0025")}
        assert "(W064): 0.000025g" in exported_recipe(page)
        volume.select_option("20l")
        assert masses(page)["W064"] == Decimal("0.01")
        select.select_option("RAL 9005")
        assert masses(page) == {"BK7H": Decimal("2120")}
        assert "配方来源: 预设配方" in exported_recipe(page)
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    test_workflow()
    print("Browser dose, availability, volume, language and TXT checks passed.")
