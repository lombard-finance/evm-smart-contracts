pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";

/// @title BytesArrays
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
library BytesArrays {
    function Same(
        bytes storage arr1,
        bytes memory arr2
    ) internal view returns (bool same) {
        if (arr1.length != arr2.length) {
            return false;
        }
        for (uint256 i; i < arr1.length; i++) {
            if (arr1[i] != arr2[i]) {
                return false;
            }
        }
        return true;
    }
}
